import { describe, expect, it, vi } from 'vitest'
import type { GrayImage, SharpnessResult } from './sharpness.ts'
import type { SharpnessWorkerRequest } from './sharpness.worker.ts'
import { SHARPNESS_ANALYSIS_TIMEOUT_MS, createSharpnessWorkerAnalyzer } from './sharpnessWorkerClient.ts'
import { createMeasurement } from '../test/measurements.ts'
import { renderScene } from '../test/syntheticImages.ts'
import { createPhotoFingerprint } from './photoFingerprint.ts'
import { createDecodeBudget } from './decodeBudget.ts'
import { createAnalysisQueue } from './sharpnessQueue.ts'

// jsdom에는 Web Worker가 없으므로 메시지 주고받기만 흉내 내는 가짜 Worker를 쓴다.
class FakeWorker extends EventTarget {
  readonly requests: { request: SharpnessWorkerRequest; transfer: Transferable[] }[] = []
  terminated = false

  postMessage(request: SharpnessWorkerRequest, transfer: Transferable[] = []) {
    this.requests.push({ request, transfer })
  }

  terminate() {
    this.terminated = true
  }

  respond(index: number, result: SharpnessResult) {
    this.dispatchEvent(new MessageEvent('message', { data: { jobId: this.requests[index]!.request.jobId, result } }))
  }

  crash() {
    this.dispatchEvent(new Event('error'))
  }
}

function createWorkers() {
  const workers: FakeWorker[] = []
  const createWorker = vi.fn(() => {
    const worker = new FakeWorker()
    workers.push(worker)
    return worker as unknown as Worker
  })
  return { workers, createWorker }
}

const photo = new File([new Uint8Array([1, 2, 3])], 'a.png', { type: 'image/png' })

describe('createSharpnessWorkerAnalyzer', () => {
  it('sends the original file to a worker and reuses idle workers', async () => {
    const { workers, createWorker } = createWorkers()
    const analyzer = createSharpnessWorkerAnalyzer({ createWorker })

    const first = analyzer.analyze(photo)
    const second = analyzer.analyze(photo)
    expect(workers).toHaveLength(2)
    expect(workers[0]!.requests[0]!.request).toMatchObject({ kind: 'file', file: photo })

    workers[0]!.respond(0, { status: 'blurry', cause: 'unknown' })
    workers[1]!.respond(0, { status: 'sharp' })
    await expect(first).resolves.toEqual({ status: 'blurry', cause: 'unknown' })
    await expect(second).resolves.toEqual({ status: 'sharp' })

    const third = analyzer.analyze(photo)
    expect(createWorker).toHaveBeenCalledTimes(2)
    workers[1]!.respond(1, { status: 'sharp' })
    await expect(third).resolves.toEqual({ status: 'sharp' })
  })

  it('fails only the crashed worker job and uses a new worker afterwards', async () => {
    const { workers, createWorker } = createWorkers()
    const analyzer = createSharpnessWorkerAnalyzer({ createWorker })

    const crashed = analyzer.analyze(photo)
    workers[0]!.crash()
    await expect(crashed).resolves.toEqual({ status: 'unavailable', reason: 'failed' })
    expect(workers[0]!.terminated).toBe(true)

    const next = analyzer.analyze(photo)
    expect(workers).toHaveLength(2)
    workers[1]!.respond(0, { status: 'sharp' })
    await expect(next).resolves.toEqual({ status: 'sharp' })
  })

  it('stops a stuck analysis after the time limit, replaces only that worker and keeps analyzing other photos', async () => {
    vi.useFakeTimers()
    try {
      const { workers, createWorker } = createWorkers()
      const analyzer = createSharpnessWorkerAnalyzer({ createWorker, timeoutMs: 1000 })

      const stuck = analyzer.analyze(photo)
      const other = analyzer.analyze(photo)
      vi.advanceTimersByTime(600)
      workers[1]!.respond(0, { status: 'sharp' })
      await expect(other).resolves.toEqual({ status: 'sharp' })

      vi.advanceTimersByTime(400)
      await expect(stuck).resolves.toEqual({ status: 'unavailable', reason: 'timeout' })
      expect(workers[0]!.terminated).toBe(true)
      expect(workers[1]!.terminated).toBe(false)
      // 시간 초과 뒤 늦게 온 응답은 무시한다.
      workers[0]!.respond(0, { status: 'blurry', cause: 'unknown' })

      // 끝난 분석의 제한 시간은 해제되므로 재사용한 Worker의 다음 분석을 끊지 않는다.
      const reused = analyzer.analyze(photo)
      const replacement = analyzer.analyze(photo)
      expect(workers).toHaveLength(3)
      vi.advanceTimersByTime(999)
      workers[1]!.respond(1, { status: 'sharp' })
      workers[2]!.respond(0, { status: 'blurry', cause: 'shake' })
      await expect(reused).resolves.toEqual({ status: 'sharp' })
      await expect(replacement).resolves.toEqual({ status: 'blurry', cause: 'shake' })
      expect(workers[1]!.terminated).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('applies a default time limit to every analysis', async () => {
    vi.useFakeTimers()
    try {
      const { workers, createWorker } = createWorkers()
      const analyzer = createSharpnessWorkerAnalyzer({ createWorker })
      const pending = analyzer.analyze(photo)
      vi.advanceTimersByTime(SHARPNESS_ANALYSIS_TIMEOUT_MS - 1)
      expect(workers[0]!.terminated).toBe(false)
      vi.advanceTimersByTime(1)
      await expect(pending).resolves.toEqual({ status: 'unavailable', reason: 'timeout' })
      expect(workers[0]!.terminated).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('returns the measurement from the same worker analysis for the evaluation tool', async () => {
    const { workers, createWorker } = createWorkers()
    const analyzer = createSharpnessWorkerAnalyzer({ createWorker })
    const measurement = createMeasurement({ score: 0.0123, hasUnjudgedDirection: false, noise: 0.4 })

    const measured = analyzer.measure(photo)
    const verdictOnly = analyzer.analyze(photo)
    workers[0]!.dispatchEvent(
      new MessageEvent('message', { data: { jobId: workers[0]!.requests[0]!.request.jobId, result: { status: 'blurry', cause: 'unknown' }, measurement } }),
    )
    workers[1]!.dispatchEvent(
      new MessageEvent('message', { data: { jobId: workers[1]!.requests[0]!.request.jobId, result: { status: 'blurry', cause: 'unknown' }, measurement } }),
    )

    await expect(measured).resolves.toEqual({ result: { status: 'blurry', cause: 'unknown' }, measurement })
    await expect(verdictOnly).resolves.toEqual({ status: 'blurry', cause: 'unknown' })
    // 측정값이 없는 응답(이전 Worker 등)도 실패로 보지 않고 측정값만 비운다.
    const withoutMeasurement = analyzer.measure(photo)
    workers[1]!.respond(1, { status: 'sharp' })
    await expect(withoutMeasurement).resolves.toEqual({ result: { status: 'sharp' }, measurement: null })
  })

  it('returns the blur verdict and the similarity fingerprint from one worker analysis', async () => {
    const { workers, createWorker } = createWorkers()
    const analyzer = createSharpnessWorkerAnalyzer({ createWorker })
    const fingerprint = createPhotoFingerprint(renderScene(128, 96, 1))!
    const reply = (worker: FakeWorker, index: number, data: object) =>
      worker.dispatchEvent(new MessageEvent('message', { data: { jobId: worker.requests[index]!.request.jobId, ...data } }))

    const analyzed = analyzer.analyzePhoto(photo)
    const malformed = analyzer.analyzePhoto(photo)
    reply(workers[0]!, 0, { result: { status: 'sharp' }, measurement: null, fingerprint })
    // 형식이 맞지 않는 지문은 쓰지 않는다. 흐림 판정은 그대로 쓴다.
    reply(workers[1]!, 0, { result: { status: 'blurry', cause: 'shake' }, measurement: null, fingerprint: { ...fingerprint, pixels: [1, 2] } })

    await expect(analyzed).resolves.toEqual({ sharpness: { status: 'sharp' }, fingerprint })
    await expect(malformed).resolves.toEqual({ sharpness: { status: 'blurry', cause: 'shake' }, fingerprint: null })
    // 평가 도구의 측정 결과에는 지문을 섞지 않는다.
    const measured = analyzer.measure(photo)
    reply(workers[1]!, 1, { result: { status: 'sharp' }, measurement: null, fingerprint })
    await expect(measured).resolves.toEqual({ result: { status: 'sharp' }, measurement: null })
  })

  it('leaves the fingerprint empty when the analysis fails, crashes or times out', async () => {
    vi.useFakeTimers()
    try {
      const { workers, createWorker } = createWorkers()
      const analyzer = createSharpnessWorkerAnalyzer({ createWorker, timeoutMs: 1000 })
      const crashed = analyzer.analyzePhoto(photo)
      workers[0]!.crash()
      await expect(crashed).resolves.toEqual({ sharpness: { status: 'unavailable', reason: 'failed' }, fingerprint: null })

      const stuck = analyzer.analyzePhoto(photo)
      vi.advanceTimersByTime(1000)
      await expect(stuck).resolves.toEqual({ sharpness: { status: 'unavailable', reason: 'timeout' }, fingerprint: null })
    } finally {
      vi.useRealTimers()
    }
    const unsupported = createSharpnessWorkerAnalyzer({ createWorker: null })
    await expect(unsupported.analyzePhoto(photo)).resolves.toEqual({
      sharpness: { status: 'unavailable', reason: 'unsupported' },
      fingerprint: null,
    })
  })

  it('reports analysis as unsupported without Web Worker', async () => {
    const analyzer = createSharpnessWorkerAnalyzer({ createWorker: null })
    await expect(analyzer.analyze(photo)).resolves.toEqual({ status: 'unavailable', reason: 'unsupported' })
    await expect(analyzer.measure(photo)).resolves.toEqual({
      result: { status: 'unavailable', reason: 'unsupported' },
      measurement: null,
    })
  })

  it('terminates every worker on dispose and settles pending analyses', async () => {
    const { workers, createWorker } = createWorkers()
    const analyzer = createSharpnessWorkerAnalyzer({ createWorker })
    const pending = analyzer.analyze(photo)

    analyzer.dispose()

    expect(workers.every((worker) => worker.terminated)).toBe(true)
    await expect(pending).resolves.toEqual({ status: 'unavailable', reason: 'failed' })
    await expect(analyzer.analyze(photo)).resolves.toEqual({ status: 'unavailable', reason: 'failed' })
    expect(createWorker).toHaveBeenCalledTimes(1)
  })

  it('without OffscreenCanvas, prepares pixels on the main thread and transfers them instead of copying', async () => {
    const { workers, createWorker } = createWorkers()
    const image: GrayImage = { width: 2, height: 2, pixels: new Float32Array(4) }
    const prepareOnMainThread = vi.fn(async () => image)
    const analyzer = createSharpnessWorkerAnalyzer({ createWorker, prepareOnMainThread })

    const result = analyzer.analyze(photo)
    await vi.waitFor(() => expect(workers[0]?.requests).toHaveLength(1))

    expect(prepareOnMainThread).toHaveBeenCalledWith(photo)
    const { request, transfer } = workers[0]!.requests[0]!
    expect(request).toMatchObject({ kind: 'pixels', image })
    expect(transfer).toEqual([image.pixels.buffer])
    workers[0]!.respond(0, { status: 'sharp' })
    await expect(result).resolves.toEqual({ status: 'sharp' })
  })

  it('treats a main-thread decoding failure as unavailable, not blurry', async () => {
    const { workers, createWorker } = createWorkers()
    const analyzer = createSharpnessWorkerAnalyzer({
      createWorker,
      prepareOnMainThread: async () => {
        throw new Error('decode failed')
      },
    })

    await expect(analyzer.analyze(photo)).resolves.toEqual({ status: 'unavailable', reason: 'failed' })
    expect(workers).toHaveLength(0)
  })
})

describe('Worker analysis behind the decode budget queue', () => {
  const FAILED: SharpnessResult = { status: 'unavailable', reason: 'failed' }
  const TELE_42MP = 7952 * 5304
  const PHONE_12MP = 4032 * 3024
  const named = (name: string) => new File([new Uint8Array([1])], name, { type: 'image/jpeg' })

  function setup() {
    const { workers, createWorker } = createWorkers()
    const analyzer = createSharpnessWorkerAnalyzer({ createWorker })
    const budget = createDecodeBudget(36_000_000)
    const queue = createAnalysisQueue((file) => analyzer.analyze(file), FAILED, 2, budget)
    const results = new Map<string, SharpnessResult>()
    const add = (name: string, cost: number) => queue.enqueue(name, named(name), (result) => results.set(name, result), cost)
    const sentTo = () =>
      workers.flatMap((worker, index) =>
        worker.requests.map(({ request }) => ({ worker: index, name: request.kind === 'file' ? (request.file as File).name : null })),
      )
    return { workers, budget, results, add, sentTo }
  }

  it('starts the 20 s limit when a photo reaches a worker, not while it waits for the budget', async () => {
    vi.useFakeTimers()
    try {
      const { workers, budget, results, add, sentTo } = setup()
      add('tele1', TELE_42MP)
      add('tele2', TELE_42MP)
      add('waits30s', PHONE_12MP)
      await vi.advanceTimersByTimeAsync(0)
      expect(sentTo()).toEqual([{ worker: 0, name: 'tele1' }])

      await vi.advanceTimersByTimeAsync(15_000)
      workers[0]!.respond(0, { status: 'sharp' })
      await vi.advanceTimersByTimeAsync(0)
      expect(sentTo().map(({ name }) => name)).toEqual(['tele1', 'tele2'])

      await vi.advanceTimersByTimeAsync(15_000)
      workers[0]!.respond(1, { status: 'sharp' })
      await vi.advanceTimersByTimeAsync(0)
      // 큐에서 30초 기다린 사진도 Worker에 전달된 뒤부터 20초를 쓴다.
      expect(sentTo().map(({ name }) => name)).toEqual(['tele1', 'tele2', 'waits30s'])
      await vi.advanceTimersByTimeAsync(19_999)
      expect(workers.some((worker) => worker.terminated)).toBe(false)
      workers[0]!.respond(2, { status: 'blurry', cause: 'shake' })
      await vi.advanceTimersByTimeAsync(0)

      expect(results.get('waits30s')).toEqual({ status: 'blurry', cause: 'shake' })
      expect(results.get('tele1')).toEqual({ status: 'sharp' })
      expect(results.get('tele2')).toEqual({ status: 'sharp' })
      expect(budget.inUse()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('returns the budget after a timeout or a worker crash and continues on a new worker, ignoring late replies', async () => {
    vi.useFakeTimers()
    try {
      const { workers, budget, results, add, sentTo } = setup()
      add('stuck', TELE_42MP)
      add('crashes', TELE_42MP)
      add('next', PHONE_12MP)
      await vi.advanceTimersByTimeAsync(0)
      expect(budget.holders()).toBe(1)

      await vi.advanceTimersByTimeAsync(20_000)
      expect(results.get('stuck')).toEqual({ status: 'unavailable', reason: 'timeout' })
      expect(workers[0]!.terminated).toBe(true)
      expect(sentTo()).toEqual([
        { worker: 0, name: 'stuck' },
        { worker: 1, name: 'crashes' },
      ])
      expect(budget.holders()).toBe(1)
      // 종료된 Worker의 늦은 응답은 결과·예산에 영향이 없다.
      workers[0]!.respond(0, { status: 'sharp' })

      workers[1]!.crash()
      await vi.advanceTimersByTimeAsync(0)
      expect(results.get('crashes')).toEqual({ status: 'unavailable', reason: 'failed' })
      expect(sentTo().at(-1)).toEqual({ worker: 2, name: 'next' })
      workers[2]!.respond(0, { status: 'sharp' })
      await vi.advanceTimersByTimeAsync(0)

      expect(results.get('stuck')).toEqual({ status: 'unavailable', reason: 'timeout' })
      expect(results.get('next')).toEqual({ status: 'sharp' })
      expect(budget.inUse()).toBe(0)
      expect(budget.holders()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })
})

// 알려진 한계(docs/architecture.md): 메인 스레드 디코딩은 중단할 수 없고 Worker 제한 시간 밖에 있다.
// 끝나지 않으면 그 사진이 쥔 예산 때문에 큐 전체가 기다린다. 예산을 일찍 돌려주지 않는 대신, 늦게라도 끝나거나 실패하면 다시 진행해야 한다.
describe('Main-thread preparation behind the decode budget queue', () => {
  const FAILED: SharpnessResult = { status: 'unavailable', reason: 'failed' }
  const TELE_42MP = 7952 * 5304
  const PHONE_12MP = 4032 * 3024
  const named = (name: string) => new File([new Uint8Array([1])], name, { type: 'image/jpeg' })
  const image = (): GrayImage => ({ width: 2, height: 2, pixels: new Float32Array(4) })

  function setup() {
    const { workers, createWorker } = createWorkers()
    // 이름이 stuck인 사진의 메인 스레드 준비만 테스트가 직접 끝낸다. 나머지는 곧바로 끝난다.
    const stuck: { resolve: (image: GrayImage) => void; reject: (error: Error) => void }[] = []
    const prepareOnMainThread = vi.fn((file: Blob) =>
      (file as File).name === 'stuck'
        ? new Promise<GrayImage>((resolve, reject) => stuck.push({ resolve, reject }))
        : Promise.resolve(image()),
    )
    const analyzer = createSharpnessWorkerAnalyzer({ createWorker, prepareOnMainThread })
    const budget = createDecodeBudget(36_000_000)
    const queue = createAnalysisQueue((file) => analyzer.analyze(file), FAILED, 2, budget)
    const results = new Map<string, SharpnessResult>()
    const add = (name: string, cost: number) => queue.enqueue(name, named(name), (result) => results.set(name, result), cost)
    const prepared = () => prepareOnMainThread.mock.calls.map(([file]) => (file as File).name)
    const requests = () => workers.flatMap((worker) => worker.requests)
    return { workers, stuck, analyzer, budget, queue, results, add, prepared, requests }
  }

  it('keeps the budget while a main-thread preparation has not finished, without applying the worker time limit', async () => {
    vi.useFakeTimers()
    try {
      const { workers, stuck, budget, results, add, prepared, requests } = setup()
      add('stuck', TELE_42MP)
      add('next', PHONE_12MP)
      await vi.advanceTimersByTimeAsync(60_000)

      expect(prepared()).toEqual(['stuck'])
      expect(requests()).toEqual([])
      expect(results.size).toBe(0)
      expect(budget.inUse()).toBe(36_000_000)
      expect(budget.holders()).toBe(1)

      // 늦게라도 끝나면 Worker로 보내고 그때부터 제한 시간을 잰다. 결과가 나오면 다음 사진이 이어서 진행한다.
      stuck[0]!.resolve(image())
      await vi.advanceTimersByTimeAsync(0)
      expect(requests().map(({ request }) => request.kind)).toEqual(['pixels'])
      workers[0]!.respond(0, { status: 'sharp' })
      await vi.advanceTimersByTimeAsync(0)
      expect(results.get('stuck')).toEqual({ status: 'sharp' })
      expect(prepared()).toEqual(['stuck', 'next'])
      workers[0]!.respond(1, { status: 'sharp' })
      await vi.advanceTimersByTimeAsync(0)

      expect(results.get('next')).toEqual({ status: 'sharp' })
      expect(budget.inUse()).toBe(0)
      expect(budget.holders()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('resumes the queue when a main-thread preparation fails late', async () => {
    vi.useFakeTimers()
    try {
      const { workers, stuck, budget, results, add, prepared } = setup()
      add('stuck', TELE_42MP)
      add('next', PHONE_12MP)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(budget.holders()).toBe(1)

      stuck[0]!.reject(new Error('decode failed'))
      await vi.advanceTimersByTimeAsync(0)
      expect(results.get('stuck')).toEqual(FAILED)
      expect(prepared()).toEqual(['stuck', 'next'])
      workers[0]!.respond(0, { status: 'sharp' })
      await vi.advanceTimersByTimeAsync(0)

      expect(results.get('next')).toEqual({ status: 'sharp' })
      expect(budget.inUse()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the budget of a removed photo until its main-thread preparation ends, then drops its result', async () => {
    vi.useFakeTimers()
    try {
      const { workers, stuck, budget, queue, results, add, prepared } = setup()
      add('stuck', PHONE_12MP)
      add('big', TELE_42MP)
      await vi.advanceTimersByTimeAsync(0)
      queue.cancel('stuck')
      await vi.advanceTimersByTimeAsync(30_000)
      // 지운 사진도 메인 스레드에서 아직 디코딩 중일 수 있으므로 42 MP 사진을 시작하지 않는다.
      expect(prepared()).toEqual(['stuck'])
      expect(budget.inUse()).toBe(PHONE_12MP)

      stuck[0]!.resolve(image())
      await vi.advanceTimersByTimeAsync(0)
      workers[0]!.respond(0, { status: 'sharp' })
      await vi.advanceTimersByTimeAsync(0)
      expect(results.has('stuck')).toBe(false)
      expect(prepared()).toEqual(['stuck', 'big'])
      workers[0]!.respond(1, { status: 'sharp' })
      await vi.advanceTimersByTimeAsync(0)
      expect(results.get('big')).toEqual({ status: 'sharp' })
      expect(budget.inUse()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not send late main-thread pixels to a worker after dispose and returns the budget when the preparation ends', async () => {
    const { workers, stuck, analyzer, budget, queue, results, add } = setup()
    add('stuck', TELE_42MP)
    add('next', PHONE_12MP)
    await vi.waitFor(() => expect(stuck).toHaveLength(1))
    queue.dispose()
    analyzer.dispose()

    stuck[0]!.resolve(image())
    await vi.waitFor(() => expect(budget.holders()).toBe(0))
    expect(workers).toHaveLength(0)
    expect(results.size).toBe(0)
    expect(budget.inUse()).toBe(0)
  })
})
