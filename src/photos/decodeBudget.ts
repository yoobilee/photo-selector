// 원본 크기 디코딩이 동시에 차지할 수 있는 화소 수의 상한.
// iPhone 실측(2026-12-09)에서 42MP 사진은 다른 원본 디코딩과 겹치면 Worker 제한 20초를 넘겼다.
// 36MP는 18MP 이하 두 장은 함께, 42MP는 혼자 처리한다. PC·iPhone 실기기 비교(2026-12-10~11) 뒤 확정한 값이다(docs/architecture.md).
export const ANALYSIS_DECODE_BUDGET_PIXELS = 36_000_000

// 원본의 가로·세로로 디코딩 비용(화소 수)을 구한다. 정확히 계산할 수 없는 크기는 null(알 수 없음)이다.
export function toDecodeCost(width: unknown, height: unknown): number | null {
  if (!isPositiveSafeInteger(width) || !isPositiveSafeInteger(height)) return null
  const pixels = width * height
  return Number.isSafeInteger(pixels) ? pixels : null
}

export interface DecodeBudget {
  // 지금 이 비용의 작업을 시작해도 되는지. 아무 작업도 예산을 쓰지 않으면 비용과 관계없이 시작할 수 있다.
  canStart(cost: number | null | undefined): boolean
  // 예산을 차지하고, 작업이 끝날 때 부를 반환 함수를 돌려준다. 반환은 여러 번 불러도 한 번만 반영된다.
  acquire(cost: number | null | undefined): () => void
  inUse(): number
  holders(): number
}

// 알 수 없거나 잘못된 비용은 상한 전체로 보고(혼자 실행), 상한보다 큰 비용은 상한만큼 차지한다.
export function createDecodeBudget(capacity: number): DecodeBudget {
  if (!isPositiveSafeInteger(capacity)) throw new RangeError(`decode budget capacity must be a positive integer: ${capacity}`)
  let used = 0
  let holders = 0

  const charge = (cost: number | null | undefined) => (isPositiveSafeInteger(cost) ? Math.min(cost, capacity) : capacity)
  const canStart = (cost: number | null | undefined) => holders === 0 || used + charge(cost) <= capacity

  return {
    canStart,
    acquire(cost) {
      if (!canStart(cost)) throw new Error('decode budget acquired without room')
      const charged = charge(cost)
      used += charged
      holders += 1
      let released = false
      return () => {
        if (released) return
        released = true
        used -= charged
        holders -= 1
      }
    },
    inUse: () => used,
    holders: () => holders,
  }
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}
