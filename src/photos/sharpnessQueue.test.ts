import { describe, expect, it, vi } from 'vitest'
import type { SharpnessResult } from './sharpness.ts'
import { createDecodeBudget } from './decodeBudget.ts'
import { createAnalysisQueue, createSharpnessQueue } from './sharpnessQueue.ts'

const SHARP: SharpnessResult = { status: 'sharp' }
const BLURRY: SharpnessResult = { status: 'blurry', cause: 'unknown' }

// 호출 순서대로 끝낼 수 있는 가짜 분석기
function createControlledAnalyzer() {
  const calls: { file: Blob; finish: (result: SharpnessResult) => void; fail: (error: Error) => void }[] = []
  const analyze = vi.fn(
    (file: Blob) =>
      new Promise<SharpnessResult>((resolve, reject) => {
        calls.push({ file, finish: resolve, fail: reject })
      }),
  )
  return { analyze, calls }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))
const file = (name: string) => new File([name], name)

describe('createSharpnessQueue', () => {
  it('analyzes at most the concurrency limit at once, in order', async () => {
    const { analyze, calls } = createControlledAnalyzer()
    const queue = createSharpnessQueue(analyze, 2)
    const results: string[] = []
    for (const name of ['a', 'b', 'c', 'd']) queue.enqueue(name, file(name), (result) => results.push(`${name}:${result.status}`))
    await flush()

    expect(calls.map((call) => (call.file as File).name)).toEqual(['a', 'b'])
    calls[1]!.finish(BLURRY)
    await flush()
    expect(calls.map((call) => (call.file as File).name)).toEqual(['a', 'b', 'c'])
    calls[0]!.finish(SHARP)
    calls[2]!.finish(SHARP)
    await flush()
    calls[3]!.finish(SHARP)
    await flush()

    expect(results).toEqual(['b:blurry', 'a:sharp', 'c:sharp', 'd:sharp'])
    expect(analyze).toHaveBeenCalledTimes(4)
  })

  it('passes the original file object unchanged to the analyzer', async () => {
    const { analyze, calls } = createControlledAnalyzer()
    const queue = createSharpnessQueue(analyze, 1)
    const original = new File([new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3])], 'photo.jpg', { type: 'image/jpeg' })
    queue.enqueue('a', original, () => {})
    await flush()

    expect(calls[0]!.file).toBe(original)
    calls[0]!.finish(SHARP)
    await flush()
    expect(Array.from(new Uint8Array(await original.arrayBuffer()))).toEqual([0xff, 0xd8, 0xff, 1, 2, 3])
  })

  it('does not analyze the same photo twice while it is waiting or running', async () => {
    const { analyze, calls } = createControlledAnalyzer()
    const queue = createSharpnessQueue(analyze, 1)
    const onResult = vi.fn()
    queue.enqueue('a', file('a'), onResult)
    queue.enqueue('b', file('b'), onResult)
    queue.enqueue('a', file('a'), onResult)
    queue.enqueue('b', file('b'), onResult)
    await flush()

    expect(queue.has('a')).toBe(true)
    calls[0]!.finish(SHARP)
    await flush()
    calls[1]!.finish(SHARP)
    await flush()
    expect(analyze).toHaveBeenCalledTimes(2)
    expect(onResult).toHaveBeenCalledTimes(2)
    expect(queue.has('a')).toBe(false)
  })

  it('skips a cancelled waiting photo and drops the result of a cancelled running photo', async () => {
    const { analyze, calls } = createControlledAnalyzer()
    const queue = createSharpnessQueue(analyze, 1)
    const onResult = vi.fn()
    queue.enqueue('running', file('running'), onResult)
    queue.enqueue('waiting', file('waiting'), onResult)
    queue.enqueue('next', file('next'), onResult)
    await flush()

    queue.cancel('waiting')
    queue.cancel('running')
    expect(queue.has('running')).toBe(false)
    calls[0]!.finish(BLURRY)
    await flush()

    expect(calls.map((call) => (call.file as File).name)).toEqual(['running', 'next'])
    calls[1]!.finish(SHARP)
    await flush()
    expect(onResult.mock.calls).toEqual([[SHARP]])
  })

  it('reports a failed analysis as unavailable and keeps analyzing the other photos', async () => {
    const queue = createSharpnessQueue(async (blob) => {
      if ((blob as File).name === 'broken') throw new Error('decode failed')
      if ((blob as File).name === 'throws') return Promise.reject(new Error('worker crashed'))
      return SHARP
    }, 2)
    const results = new Map<string, SharpnessResult>()
    for (const name of ['broken', 'ok', 'throws', 'ok2']) queue.enqueue(name, file(name), (result) => results.set(name, result))
    await vi.waitFor(() => expect(results.size).toBe(4))

    expect(results.get('broken')).toEqual({ status: 'unavailable', reason: 'failed' })
    expect(results.get('throws')).toEqual({ status: 'unavailable', reason: 'failed' })
    expect(results.get('ok')).toEqual(SHARP)
    expect(results.get('ok2')).toEqual(SHARP)
  })

  it('handles an analyzer that throws synchronously', async () => {
    const queue = createSharpnessQueue(() => {
      throw new Error('no worker')
    })
    const onResult = vi.fn()
    queue.enqueue('a', file('a'), onResult)
    await vi.waitFor(() => expect(onResult).toHaveBeenCalledWith({ status: 'unavailable', reason: 'failed' }))
  })

  it('stops delivering results and starting work after dispose', async () => {
    const { analyze, calls } = createControlledAnalyzer()
    const queue = createSharpnessQueue(analyze, 1)
    const onResult = vi.fn()
    queue.enqueue('a', file('a'), onResult)
    queue.enqueue('b', file('b'), onResult)
    await flush()

    queue.dispose()
    calls[0]!.finish(SHARP)
    await flush()
    queue.enqueue('c', file('c'), onResult)
    await flush()

    expect(analyze).toHaveBeenCalledTimes(1)
    expect(onResult).not.toHaveBeenCalled()
  })
})

const MP = 1_000_000
const FAILED: SharpnessResult = { status: 'unavailable', reason: 'failed' }
const TELE_42MP = 7952 * 5304
const REALBLUR_17_8MP = 5168 * 3448
const PHONE_12MP = 4032 * 3024

// 큐 안의 Promise 연결이 모두 진행되도록 마이크로태스크를 충분히 돌린다.
const settle = async () => {
  for (let index = 0; index < 20; index += 1) await Promise.resolve()
}

describe('createAnalysisQueue with a decode budget', () => {
  const startedNames = (calls: { file: Blob }[]) => calls.map((call) => (call.file as File).name)

  function setup(capacity = 36 * MP, concurrency = 2) {
    const { analyze, calls } = createControlledAnalyzer()
    const budget = createDecodeBudget(capacity)
    const queue = createAnalysisQueue(analyze, FAILED, concurrency, budget)
    const results: string[] = []
    const add = (name: string, cost?: number | null) =>
      queue.enqueue(name, file(name), (result) => results.push(`${name}:${result.status}`), cost)
    const finish = async (name: string, result: SharpnessResult = SHARP) => {
      calls.find((call) => (call.file as File).name === name)!.finish(result)
      await settle()
    }
    return { analyze, calls, budget, queue, results, add, finish }
  }

  it('runs two 12 MP photos together and two 17.8 MP photos together', async () => {
    const { calls, budget, add, finish } = setup()
    add('phone1', PHONE_12MP)
    add('phone2', PHONE_12MP)
    add('real1', REALBLUR_17_8MP)
    add('real2', REALBLUR_17_8MP)
    await settle()
    expect(startedNames(calls)).toEqual(['phone1', 'phone2'])
    expect(budget.inUse()).toBe(2 * PHONE_12MP)

    await finish('phone1')
    await finish('phone2')
    expect(startedNames(calls)).toEqual(['phone1', 'phone2', 'real1', 'real2'])
    expect(budget.inUse()).toBe(2 * REALBLUR_17_8MP)
    await finish('real1')
    await finish('real2')
    expect(budget.inUse()).toBe(0)
  })

  it('runs two photos of exactly half the budget together but not one pixel more', async () => {
    const { calls, add, finish } = setup()
    add('half1', 18 * MP)
    add('half2', 18 * MP)
    add('over1', 18 * MP + 1)
    add('over2', 18 * MP)
    await settle()
    expect(startedNames(calls)).toEqual(['half1', 'half2'])

    await finish('half1')
    await finish('half2')
    // 18 MP + 1화소와 18 MP의 합은 상한을 1화소 넘으므로 혼자 실행한다.
    expect(startedNames(calls)).toEqual(['half1', 'half2', 'over1'])
    await finish('over1')
    expect(startedNames(calls)).toEqual(['half1', 'half2', 'over1', 'over2'])
  })

  it('never runs a 42 MP photo together with another photo, large or small', async () => {
    const { calls, budget, add, finish } = setup()
    add('tele1', TELE_42MP)
    add('tele2', TELE_42MP)
    add('small', 1 * MP)
    await settle()
    expect(startedNames(calls)).toEqual(['tele1'])
    expect(budget.holders()).toBe(1)

    await finish('tele1')
    expect(startedNames(calls)).toEqual(['tele1', 'tele2'])
    expect(budget.holders()).toBe(1)
    await finish('tele2')
    expect(startedNames(calls)).toEqual(['tele1', 'tele2', 'small'])
  })

  it('does not start a 42 MP photo while a small photo is running, and the small one behind it does not overtake', async () => {
    const { calls, add, finish, results } = setup()
    add('small1', PHONE_12MP)
    add('tele', TELE_42MP)
    add('small2', PHONE_12MP)
    await settle()
    expect(startedNames(calls)).toEqual(['small1'])

    await finish('small1')
    expect(startedNames(calls)).toEqual(['small1', 'tele'])
    await finish('tele')
    expect(startedNames(calls)).toEqual(['small1', 'tele', 'small2'])
    await finish('small2')
    expect(results).toEqual(['small1:sharp', 'tele:sharp', 'small2:sharp'])
  })

  it('starts a photo larger than the whole budget once nothing else is running, so it never waits forever', async () => {
    const { calls, budget, add, finish } = setup()
    add('small', PHONE_12MP)
    add('huge48', 8064 * 6048)
    add('huge200', 200 * MP)
    await settle()
    expect(startedNames(calls)).toEqual(['small'])
    await finish('small')
    expect(startedNames(calls)).toEqual(['small', 'huge48'])
    await finish('huge48')
    expect(startedNames(calls)).toEqual(['small', 'huge48', 'huge200'])
    await finish('huge200')
    expect(budget.inUse()).toBe(0)
  })

  it('runs a photo with an unknown or invalid size alone', async () => {
    for (const unknown of [undefined, null, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
      const { calls, add, finish } = setup()
      add('small1', 1 * MP)
      add('unknown', unknown)
      add('small2', 1 * MP)
      await settle()
      expect(startedNames(calls)).toEqual(['small1'])
      await finish('small1')
      expect(startedNames(calls)).toEqual(['small1', 'unknown'])
      await finish('unknown')
      expect(startedNames(calls)).toEqual(['small1', 'unknown', 'small2'])
    }
  })

  it('still limits concurrency for photos that fit the budget', async () => {
    const { calls, add } = setup()
    for (const name of ['a', 'b', 'c']) add(name, 1)
    await settle()
    expect(startedNames(calls)).toEqual(['a', 'b'])
  })

  it('lets the photos behind proceed when a waiting photo is removed, without touching the budget', async () => {
    const { calls, budget, queue, add, finish } = setup()
    add('small1', PHONE_12MP)
    add('tele', TELE_42MP)
    add('small2', PHONE_12MP)
    await settle()
    expect(budget.inUse()).toBe(PHONE_12MP)

    queue.cancel('tele')
    await settle()
    // 막고 있던 큰 사진이 빠지면 뒤의 작은 사진은 앞 사진을 기다리지 않고 곧바로 시작한다.
    expect(startedNames(calls)).toEqual(['small1', 'small2'])
    expect(budget.inUse()).toBe(2 * PHONE_12MP)
    await finish('small1')
    await finish('small2')
    expect(startedNames(calls)).not.toContain('tele')
    expect(budget.inUse()).toBe(0)
  })

  it('keeps the budget of a removed running photo until its decoding actually ends, and drops its result', async () => {
    const { calls, budget, queue, add, finish, results } = setup()
    add('tele', TELE_42MP)
    add('small', PHONE_12MP)
    await settle()

    queue.cancel('tele')
    queue.enqueue('later', file('later'), () => {}, PHONE_12MP)
    await settle()
    // 취소해도 Worker는 아직 원본을 디코딩하고 있으므로 다음 사진을 시작하지 않는다.
    expect(startedNames(calls)).toEqual(['tele'])
    expect(budget.holders()).toBe(1)

    await finish('tele')
    expect(results).toEqual([])
    expect(startedNames(calls)).toEqual(['tele', 'small', 'later'])
  })

  it('returns the budget after a failed, rejected or synchronously throwing analysis and keeps going', async () => {
    const budget = createDecodeBudget(36 * MP)
    const results = new Map<string, SharpnessResult>()
    const queue = createAnalysisQueue(
      (blob) => {
        const name = (blob as File).name
        if (name === 'throws') throw new Error('no worker')
        if (name === 'rejects') return Promise.reject(new Error('worker crashed'))
        if (name === 'timeout') return Promise.resolve<SharpnessResult>({ status: 'unavailable', reason: 'timeout' })
        return Promise.resolve(SHARP)
      },
      FAILED,
      2,
      budget,
    )
    for (const name of ['throws', 'rejects', 'timeout', 'ok']) queue.enqueue(name, file(name), (result) => results.set(name, result), TELE_42MP)
    await vi.waitFor(() => expect(results.size).toBe(4))

    expect(results.get('throws')).toEqual(FAILED)
    expect(results.get('rejects')).toEqual(FAILED)
    expect(results.get('timeout')).toEqual({ status: 'unavailable', reason: 'timeout' })
    expect(results.get('ok')).toEqual(SHARP)
    expect(budget.inUse()).toBe(0)
  })

  it('starts nothing after dispose and returns the budget when the running analysis settles', async () => {
    const { calls, budget, queue, add, finish, results } = setup()
    add('a', PHONE_12MP)
    add('b', TELE_42MP)
    await settle()
    queue.dispose()
    add('c', 1)
    await finish('a', FAILED)

    expect(startedNames(calls)).toEqual(['a'])
    expect(results).toEqual([])
    expect(budget.inUse()).toBe(0)
  })

  it('keeps the existing behavior when no budget is given', async () => {
    const { analyze, calls } = createControlledAnalyzer()
    const queue = createAnalysisQueue(analyze, FAILED, 2)
    queue.enqueue('tele1', file('tele1'), () => {}, TELE_42MP)
    queue.enqueue('tele2', file('tele2'), () => {}, TELE_42MP)
    queue.enqueue('tele3', file('tele3'), () => {})
    await settle()
    expect(startedNames(calls)).toEqual(['tele1', 'tele2'])
  })

  it('keeps every rule under random sizes, completion orders, failures and removals (fixed seeds)', async () => {
    // mulberry32: 새 의존성 없이 재현 가능한 의사 난수
    const random = (seed: number) => () => {
      seed = (seed + 0x6d2b79f5) | 0
      let value = Math.imul(seed ^ (seed >>> 15), 1 | seed)
      value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value
      return ((value ^ (value >>> 14)) >>> 0) / 4294967296
    }
    const capacity = 36 * MP
    const costs = [PHONE_12MP, REALBLUR_17_8MP, 18 * MP, 24 * MP, TELE_42MP, 8064 * 6048, 1, undefined, null, Number.NaN, -1]
    let checkedSteps = 0

    for (let seed = 1; seed <= 25; seed += 1) {
      const next = random(seed)
      const pick = <V,>(values: readonly V[]) => values[Math.floor(next() * values.length)]!
      const { analyze, calls } = createControlledAnalyzer()
      const budget = createDecodeBudget(capacity)
      const queue = createAnalysisQueue(analyze, FAILED, 2, budget)
      const enqueued: string[] = []
      const costOf = new Map<string, number | null | undefined>()
      const cancelled = new Set<string>()
      const resultCount = new Map<string, number>()
      const done = new Set<number>()
      const runningIndices = () => calls.map((_, index) => index).filter((index) => !done.has(index))
      const nameOf = (index: number) => (calls[index]!.file as File).name
      let nextId = 0

      const check = () => {
        checkedSteps += 1
        const running = runningIndices().map(nameOf)
        expect(running.length).toBeLessThanOrEqual(2)
        expect(budget.inUse()).toBeLessThanOrEqual(capacity)
        expect(budget.holders()).toBe(running.length)
        if (running.length === 2) {
          const sum = running.reduce((total, name) => total + (costOf.get(name) as number), 0)
          expect(sum).toBeLessThanOrEqual(capacity)
        }
        // 대기 중인 사진이 있으면 반드시 무언가 진행 중이어야 한다(무기한 정지 없음).
        const started = new Set(calls.map((call) => (call.file as File).name))
        const waiting = enqueued.filter((name) => !started.has(name) && !cancelled.has(name))
        if (waiting.length > 0) expect(running.length).toBeGreaterThan(0)
      }
      const complete = (index: number, outcome: number) => {
        done.add(index)
        if (outcome < 0.7) calls[index]!.finish(SHARP)
        else if (outcome < 0.85) calls[index]!.finish({ status: 'unavailable', reason: 'timeout' })
        else calls[index]!.fail(new Error('worker crashed'))
      }

      for (let step = 0; step < 200; step += 1) {
        const action = next()
        if (action < 0.45 || runningIndices().length === 0) {
          const name = `p${nextId++}`
          const cost = pick(costs)
          enqueued.push(name)
          costOf.set(name, cost)
          queue.enqueue(name, file(name), () => resultCount.set(name, (resultCount.get(name) ?? 0) + 1), cost)
        } else if (action < 0.85) {
          complete(pick(runningIndices()), next())
        } else {
          const name = pick(enqueued)
          // 이미 결과를 받은 사진의 제거는 결과 수에 영향이 없다.
          if (!resultCount.has(name)) cancelled.add(name)
          queue.cancel(name)
        }
        await settle()
        check()
      }

      // 남은 작업을 모두 끝낸다.
      while (runningIndices().length > 0) {
        complete(runningIndices()[0]!, next())
        await settle()
        check()
      }

      expect(budget.inUse()).toBe(0)
      expect(budget.holders()).toBe(0)
      // 시작 순서는 넣은 순서를 지킨다(앞지르기 없음).
      const startOrder = calls.map((call) => enqueued.indexOf((call.file as File).name))
      expect(startOrder).toEqual([...startOrder].sort((left, right) => left - right))
      for (const name of enqueued) expect(resultCount.get(name) ?? 0).toBe(cancelled.has(name) ? 0 : 1)
    }
    expect(checkedSteps).toBeGreaterThan(5000)
  })
})

describe('createAnalysisQueue cancellation before decoding starts', () => {
  const startedNames = (calls: { file: Blob }[]) => calls.map((call) => (call.file as File).name)

  function setup(withBudget = true) {
    const { analyze, calls } = createControlledAnalyzer()
    const budget = createDecodeBudget(36 * MP)
    const queue = createAnalysisQueue(analyze, FAILED, 2, withBudget ? budget : undefined)
    const results: string[] = []
    const add = (name: string, cost?: number | null, onResult = (result: SharpnessResult): void => void results.push(`${name}:${result.status}`)) =>
      queue.enqueue(name, file(name), onResult, cost)
    const finish = async (name: string, result: SharpnessResult = SHARP) => {
      calls.find((call) => (call.file as File).name === name)!.finish(result)
      await settle()
    }
    return { analyze, calls, budget, queue, results, add, finish }
  }

  // 사진 목록 한 번의 갱신에서 여러 장을 지우면 훅은 cancel을 연달아 호출한다(usePhotoAnalysis).
  it('does not decode a waiting photo that was moved up and removed in the same update', async () => {
    const { calls, budget, queue, results, add, finish } = setup()
    add('A', PHONE_12MP)
    add('B', TELE_42MP)
    add('C', PHONE_12MP)
    await settle()
    expect(startedNames(calls)).toEqual(['A'])

    queue.cancel('B')
    queue.cancel('C')
    await settle()
    expect(startedNames(calls)).toEqual(['A'])
    expect(budget.inUse()).toBe(PHONE_12MP)
    expect(budget.holders()).toBe(1)

    await finish('A')
    expect(startedNames(calls)).toEqual(['A'])
    expect(results).toEqual(['A:sharp'])
    expect(budget.inUse()).toBe(0)
  })

  it('still starts the photo behind when only the waiting head is removed', async () => {
    const { calls, budget, queue, add, finish, results } = setup()
    add('A', PHONE_12MP)
    add('B', TELE_42MP)
    add('C', PHONE_12MP)
    await settle()

    queue.cancel('B')
    await settle()
    // 12 MP 두 장은 예산(36 MP) 안이므로 C가 A와 함께 시작한다.
    expect(startedNames(calls)).toEqual(['A', 'C'])
    expect(budget.inUse()).toBe(2 * PHONE_12MP)
    await finish('C')
    await finish('A')
    expect(results).toEqual(['C:sharp', 'A:sharp'])
    expect(budget.inUse()).toBe(0)
  })

  it('gives the freed place to the next photo when the removed ones never started decoding', async () => {
    const { calls, budget, queue, add, finish, results } = setup()
    add('A', PHONE_12MP)
    add('B', TELE_42MP)
    add('C', PHONE_12MP)
    add('D', PHONE_12MP)
    await settle()

    queue.cancel('B')
    queue.cancel('C')
    await settle()
    expect(startedNames(calls)).toEqual(['A', 'D'])
    expect(budget.inUse()).toBe(2 * PHONE_12MP)
    await finish('D')
    await finish('A')
    expect(results).toEqual(['D:sharp', 'A:sharp'])
    expect(budget.inUse()).toBe(0)
    expect(budget.holders()).toBe(0)
  })

  it('skips decoding when a photo is cancelled right after its start is scheduled and returns its budget', async () => {
    const { calls, budget, queue, add, finish, results } = setup()
    add('X', TELE_42MP)
    // enqueue 안에서 곧바로 시작이 예약되지만 실제 분석(디코딩)은 다음 마이크로태스크에서 호출된다.
    expect(budget.holders()).toBe(1)
    queue.cancel('X')
    add('Y', PHONE_12MP)
    await settle()

    expect(startedNames(calls)).toEqual(['Y'])
    expect(budget.inUse()).toBe(PHONE_12MP)
    await finish('Y')
    expect(results).toEqual(['Y:sharp'])
    expect(budget.inUse()).toBe(0)
    expect(queue.has('X')).toBe(false)
  })

  it('skips decoding when the queue is disposed right after a start is scheduled', async () => {
    const { analyze, budget, queue, add, results } = setup()
    add('X', PHONE_12MP)
    add('Y', PHONE_12MP)
    expect(budget.holders()).toBe(2)
    queue.dispose()
    await settle()

    expect(analyze).not.toHaveBeenCalled()
    expect(results).toEqual([])
    expect(budget.inUse()).toBe(0)
    expect(budget.holders()).toBe(0)
  })

  it('keeps the budget of a photo removed after its decoding started until the decoding ends', async () => {
    const { calls, budget, queue, add, finish, results } = setup()
    add('A', TELE_42MP)
    add('B', PHONE_12MP)
    await settle()
    expect(startedNames(calls)).toEqual(['A'])

    queue.cancel('A')
    await settle()
    // 디코딩이 이미 시작됐으므로 끝날 때까지 예산을 유지하고 다음 사진을 시작하지 않는다.
    expect(budget.inUse()).toBe(36 * MP)
    expect(budget.holders()).toBe(1)
    expect(startedNames(calls)).toEqual(['A'])

    await finish('A')
    expect(results).toEqual([])
    expect(startedNames(calls)).toEqual(['A', 'B'])
  })

  it('handles enqueue and cancel called from inside a result callback', async () => {
    const { calls, budget, queue, add, finish, results } = setup()
    add('A', PHONE_12MP, (result) => {
      results.push(`A:${result.status}`)
      // 결과를 받는 중에 새 사진 E를 넣고, 앞을 막던 C를 지워 E가 곧바로 시작되게 한 뒤 E도 지우고 F를 넣는다.
      add('E', PHONE_12MP)
      queue.cancel('C')
      queue.cancel('E')
      add('F', PHONE_12MP)
    })
    add('B', PHONE_12MP)
    add('C', TELE_42MP)
    await settle()
    expect(startedNames(calls)).toEqual(['A', 'B'])

    await finish('A')
    // E는 시작이 예약된 직후 지워졌으므로 디코딩하지 않고, 비운 자리에 F가 들어간다.
    expect(startedNames(calls)).toEqual(['A', 'B', 'F'])
    expect(budget.inUse()).toBe(2 * PHONE_12MP)
    await finish('B')
    await finish('F')
    expect(results).toEqual(['A:sharp', 'B:sharp', 'F:sharp'])
    expect(budget.inUse()).toBe(0)
    expect(budget.holders()).toBe(0)
  })

  it('also skips decoding a just-started photo in a queue without a budget and keeps the concurrency limit', async () => {
    const { calls, queue, add, finish, results } = setup(false)
    add('A', TELE_42MP)
    add('B', TELE_42MP)
    queue.cancel('B')
    add('C', TELE_42MP)
    add('D', TELE_42MP)
    await settle()
    // 예산이 없으면 크기와 관계없이 두 장씩 분석한다. 시작 직후 취소된 B 대신 C가 들어간다.
    expect(startedNames(calls)).toEqual(['A', 'C'])
    await finish('A')
    expect(startedNames(calls)).toEqual(['A', 'C', 'D'])
    await finish('C')
    await finish('D')
    expect(results).toEqual(['A:sharp', 'C:sharp', 'D:sharp'])
  })
})
