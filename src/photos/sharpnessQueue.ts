import type { DecodeBudget } from './decodeBudget.ts'
import type { SharpnessResult } from './sharpness.ts'

// 동시에 분석하는 사진 수. 분석 한 장마다 원본 크기로 디코딩한 화소가 메모리에 잠시 올라간다.
export const SHARPNESS_CONCURRENCY = 2

const FAILED: SharpnessResult = { status: 'unavailable', reason: 'failed' }

export interface AnalysisQueue<T> {
  // 같은 id가 이미 대기·진행 중이면 다시 넣지 않는다.
  // cost는 원본 디코딩 화소 수다. 예산을 쓰는 큐에서 cost가 없거나 잘못되면 혼자 실행한다.
  enqueue(id: string, file: Blob, onResult: (result: T) => void, cost?: number | null): void
  // 대기 중이면 분석하지 않고, 진행 중이면 결과를 버린다.
  cancel(id: string): void
  has(id: string): boolean
  // 대기 중인 분석을 모두 버리고 이후 결과를 전달하지 않는다.
  dispose(): void
}

export type SharpnessQueue = AnalysisQueue<SharpnessResult>

interface Job<T> {
  readonly id: string
  readonly file: Blob
  readonly onResult: (result: T) => void
  readonly cost: number | null | undefined
  cancelled: boolean
}

// 사진 순서대로 최대 concurrency장씩 분석한다. 한 장의 실패는 다른 사진의 분석을 멈추지 않고 failed 결과로 전달된다.
// budget을 주면 원본 디코딩 화소 합이 예산 안일 때만 다음 사진을 시작한다. 맨 앞 사진이 기다리면 뒤 사진도 앞지르지 않고,
// 예산보다 큰 사진도 진행 중인 분석이 없으면 시작하므로 무기한 기다리지 않는다.
// 예산 대기는 analyze 호출 전 큐 안에서 하므로 Worker의 분석 제한 시간에 포함되지 않는다.
export function createAnalysisQueue<T>(
  analyze: (file: Blob) => Promise<T>,
  failed: T,
  concurrency: number = SHARPNESS_CONCURRENCY,
  budget?: DecodeBudget,
): AnalysisQueue<T> {
  const waiting: Job<T>[] = []
  // 취소된 진행 중 분석도 끝날 때까지 동시 실행 수에 포함한다.
  const running = new Set<Job<T>>()
  let disposed = false

  const start = (job: Job<T>) => {
    running.add(job)
    const release = budget?.acquire(job.cost)
    // analyze가 동기적으로 예외를 던져도 같은 실패 경로로 처리한다.
    // 성공·실패·시간 초과·Worker 오류 모두 analyze가 끝난 이 지점에서 예산을 돌려준다. 취소된 분석도 Worker가 디코딩을 끝낼 때까지 예산을 유지한다.
    // 시작이 예약된 뒤 analyze를 호출하기 전에 취소되거나 큐가 버려지면(여러 장을 한 번에 제거하는 갱신 등) 디코딩을 시작하지 않는다.
    // 아직 디코딩 전이므로 아래에서 예산을 곧바로 돌려줘도 안전하다.
    Promise.resolve()
      .then(() => (job.cancelled || disposed ? failed : analyze(job.file)))
      .catch((): T => failed)
      .then((result) => {
        running.delete(job)
        release?.()
        if (!job.cancelled && !disposed) job.onResult(result)
        pump()
      })
  }

  const pump = () => {
    while (!disposed && running.size < concurrency) {
      const job = waiting[0]
      if (!job || (budget && !budget.canStart(job.cost))) return
      waiting.shift()
      start(job)
    }
  }

  const find = (id: string) =>
    waiting.find((job) => job.id === id) ?? [...running].find((job) => job.id === id && !job.cancelled)

  return {
    enqueue(id, file, onResult, cost) {
      if (disposed || find(id)) return
      waiting.push({ id, file, onResult, cost, cancelled: false })
      pump()
    },
    cancel(id) {
      const index = waiting.findIndex((job) => job.id === id)
      if (index !== -1) waiting.splice(index, 1)
      for (const job of running) if (job.id === id) job.cancelled = true
      // 예산을 기다리던 맨 앞 사진이 빠지면 뒤 사진이 바로 시작할 수 있다.
      if (index === 0) pump()
    },
    has(id) {
      return find(id) !== undefined
    },
    dispose() {
      disposed = true
      waiting.length = 0
      for (const job of running) job.cancelled = true
    },
  }
}

export function createSharpnessQueue(
  analyze: (file: Blob) => Promise<SharpnessResult>,
  concurrency: number = SHARPNESS_CONCURRENCY,
): SharpnessQueue {
  return createAnalysisQueue(analyze, FAILED, concurrency)
}
