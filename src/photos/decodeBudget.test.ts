import { describe, expect, it } from 'vitest'
import { ANALYSIS_DECODE_BUDGET_PIXELS, createDecodeBudget, toDecodeCost } from './decodeBudget.ts'

const MP = 1_000_000

describe('toDecodeCost', () => {
  it('uses width × height of the original photo', () => {
    expect(toDecodeCost(7952, 5304)).toBe(42_177_408)
    expect(toDecodeCost(4032, 3024)).toBe(12_192_768)
    expect(toDecodeCost(1, 1)).toBe(1)
  })

  it('returns null when the size is missing, not a positive integer, or too large to multiply exactly', () => {
    for (const [width, height] of [
      [undefined, 100],
      [100, null],
      [0, 100],
      [100, -1],
      [10.5, 100],
      [Number.NaN, 100],
      [Number.POSITIVE_INFINITY, 100],
      ['100', 100],
      [Number.MAX_SAFE_INTEGER + 1, 1],
      // 각각은 안전한 정수지만 곱은 정확히 표현할 수 없다.
      [2 ** 30, 2 ** 30],
    ] as const) {
      expect(toDecodeCost(width, height)).toBeNull()
    }
  })
})

describe('createDecodeBudget', () => {
  it('starts at 36 million pixels so two photos up to 18 MP run together and a 42 MP photo runs alone', () => {
    expect(ANALYSIS_DECODE_BUDGET_PIXELS).toBe(36_000_000)
  })

  it('rejects a capacity that is not a positive safe integer', () => {
    for (const capacity of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => createDecodeBudget(capacity)).toThrow(RangeError)
    }
  })

  it('admits work while the total stays within the capacity, at the exact boundary too', () => {
    const budget = createDecodeBudget(36 * MP)
    const first = budget.acquire(18 * MP)
    expect(budget.canStart(18 * MP)).toBe(true)
    const second = budget.acquire(18 * MP)
    expect(budget.inUse()).toBe(36 * MP)
    expect(budget.canStart(1)).toBe(false)
    first()
    second()
    expect(budget.inUse()).toBe(0)
  })

  it('refuses work one pixel over the capacity while something else is running', () => {
    const budget = createDecodeBudget(36 * MP)
    const release = budget.acquire(18 * MP)
    expect(budget.canStart(18 * MP + 1)).toBe(false)
    expect(budget.canStart(18 * MP - 1)).toBe(true)
    release()
  })

  it('lets a photo larger than the capacity start when nothing else holds the budget, and then blocks the rest', () => {
    const budget = createDecodeBudget(36 * MP)
    expect(budget.canStart(48 * MP)).toBe(true)
    const release = budget.acquire(48 * MP)
    // 상한보다 큰 사진은 상한만큼 차지한다(사용량이 상한을 넘지 않는다).
    expect(budget.inUse()).toBe(36 * MP)
    expect(budget.canStart(1)).toBe(false)
    release()
    expect(budget.inUse()).toBe(0)
  })

  it('treats an unknown or invalid cost as the whole capacity so it runs alone', () => {
    const budget = createDecodeBudget(36 * MP)
    for (const cost of [null, undefined, 0, -5, 2.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(budget.canStart(cost)).toBe(true)
      const release = budget.acquire(cost)
      expect(budget.inUse()).toBe(36 * MP)
      expect(budget.canStart(1)).toBe(false)
      release()
    }
    const small = budget.acquire(1)
    expect(budget.canStart(null)).toBe(false)
    small()
  })

  it('ignores a second release of the same work', () => {
    const budget = createDecodeBudget(36 * MP)
    const first = budget.acquire(12 * MP)
    const second = budget.acquire(12 * MP)
    first()
    first()
    expect(budget.inUse()).toBe(12 * MP)
    expect(budget.holders()).toBe(1)
    second()
    expect(budget.inUse()).toBe(0)
    expect(budget.holders()).toBe(0)
  })

  it('throws instead of overcommitting when work is acquired without room', () => {
    const budget = createDecodeBudget(36 * MP)
    const release = budget.acquire(30 * MP)
    expect(() => budget.acquire(12 * MP)).toThrow()
    expect(budget.inUse()).toBe(30 * MP)
    release()
  })
})
