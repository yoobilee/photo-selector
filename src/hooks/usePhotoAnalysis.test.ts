import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Photo } from '../photos/photo.ts'
import type { PhotoAnalysis, SharpnessAnalyzer } from '../photos/sharpnessWorkerClient.ts'
import { usePhotoAnalysis } from './usePhotoAnalysis.ts'

// jsdom에는 Web Worker가 없으므로 분석기만 테스트에서 끝내는 가짜로 바꾼다. 큐·디코딩 화소 예산·취소는 실제 코드다.
const analyzer = vi.hoisted(() => ({
  started: [] as string[],
  pending: new Map<string, (analysis: PhotoAnalysis) => void>(),
}))
vi.mock('../photos/sharpnessWorkerClient.ts', () => ({
  createSharpnessWorkerAnalyzer: () => ({
    analyzePhoto: (file: Blob) =>
      new Promise<PhotoAnalysis>((resolve) => {
        const name = (file as File).name
        analyzer.started.push(name)
        analyzer.pending.set(name, resolve)
      }),
    analyze: vi.fn(),
    measure: vi.fn(),
    dispose: vi.fn(),
  }),
}))

const MP = 1_000_000
const PHONE_12MP = 4032 * 3024
const TELE_42MP = 7952 * 5304
const FAILED: PhotoAnalysis = { sharpness: { status: 'unavailable', reason: 'failed' }, fingerprint: null }
const SHARP: PhotoAnalysis = { sharpness: { status: 'sharp' }, fingerprint: null }
const selectPhotoAnalysis = (photoAnalyzer: SharpnessAnalyzer) => photoAnalyzer.analyzePhoto

function photo(id: string, decodePixels: number | null, width = 4032, height = 3024): Photo {
  return { id, source: new File([id], id, { type: 'image/jpeg' }), format: 'jpeg', width, height, decodePixels, thumbnailUrl: `blob:${id}` }
}

function renderAnalysis(photos: readonly Photo[]) {
  return renderHook(({ list }) => usePhotoAnalysis(list, selectPhotoAnalysis, FAILED), { initialProps: { list: photos } })
}

const settle = () =>
  act(async () => {
    for (let index = 0; index < 20; index += 1) await Promise.resolve()
  })

async function finish(name: string) {
  await act(async () => analyzer.pending.get(name)!(SHARP))
  await settle()
}

describe('usePhotoAnalysis decode budget', () => {
  beforeEach(() => {
    analyzer.started.length = 0
    analyzer.pending.clear()
  })

  it('charges the decode cost read from the file, not the display size', async () => {
    // 표시 크기는 EXIF 해상도로 3000×2000(6 MP)이지만 실제 디코딩은 6000×4000(24 MP)인 사진 두 장
    const { unmount } = renderAnalysis([photo('A', 24 * MP, 3000, 2000), photo('B', 24 * MP, 3000, 2000)])
    await settle()
    expect(analyzer.started).toEqual(['A'])

    await finish('A')
    expect(analyzer.started).toEqual(['A', 'B'])
    unmount()
  })

  it('runs a photo whose decode cost is unknown alone, even if it looks small', async () => {
    const { unmount } = renderAnalysis([photo('unknown', null, 40, 30), photo('small', PHONE_12MP)])
    await settle()
    expect(analyzer.started).toEqual(['unknown'])

    await finish('unknown')
    expect(analyzer.started).toEqual(['unknown', 'small'])
    unmount()
  })

  it('keeps analyzing two ordinary 12 MP photos together', async () => {
    const { result, unmount } = renderAnalysis([photo('A', PHONE_12MP), photo('B', PHONE_12MP), photo('C', PHONE_12MP)])
    await settle()
    expect(analyzer.started).toEqual(['A', 'B'])

    await finish('B')
    expect(analyzer.started).toEqual(['A', 'B', 'C'])
    expect([...result.current.keys()]).toEqual(['B'])
    unmount()
  })
})

describe('usePhotoAnalysis removal of several waiting photos in one update', () => {
  beforeEach(() => {
    analyzer.started.length = 0
    analyzer.pending.clear()
  })

  const A = photo('A', PHONE_12MP)
  const B = photo('B', TELE_42MP, 7952, 5304)
  const C = photo('C', PHONE_12MP)
  const D = photo('D', PHONE_12MP)

  it('does not analyze waiting photos that are removed together', async () => {
    const { rerender, result, unmount } = renderAnalysis([A, B, C])
    await settle()
    expect(analyzer.started).toEqual(['A'])

    rerender({ list: [A] })
    await settle()
    expect(analyzer.started).toEqual(['A'])

    await finish('A')
    expect(analyzer.started).toEqual(['A'])
    expect([...result.current.keys()]).toEqual(['A'])
    unmount()
  })

  it('starts the photo behind when only the waiting head is removed', async () => {
    const { rerender, unmount } = renderAnalysis([A, B, C])
    await settle()

    rerender({ list: [A, C] })
    await settle()
    expect(analyzer.started).toEqual(['A', 'C'])
    unmount()
  })

  it('moves on to the next photo after two waiting photos are removed together', async () => {
    const { rerender, result, unmount } = renderAnalysis([A, B, C, D])
    await settle()

    rerender({ list: [A, D] })
    await settle()
    expect(analyzer.started).toEqual(['A', 'D'])

    await finish('D')
    await finish('A')
    expect([...result.current.keys()].sort()).toEqual(['A', 'D'])
    unmount()
  })
})
