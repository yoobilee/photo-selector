import { expect, test, type Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { readImageDecodeSize } from '../src/photos/imageDecodeSize.ts'
import { exifResolutionSegment, insertAfterJpegStart, paddingSegment, type ByteArray } from '../src/test/imageHeaders.ts'

// 실제 브라우저의 미리보기 디코딩, 원본 구조 판독, 분석 큐와 분석 디코딩을 모의 객체 없이 함께 확인한다.
// 사진은 브라우저 캔버스로 만든 JPEG다. 원본 분석 디코딩이 언제 겹쳤는지는 앱보다 먼저 감싼 API로 기록한다.
// - Worker 경로(Chromium): 원본 File을 Worker로 보낸 때부터 그 분석의 응답까지
// - 메인 스레드 경로(OffscreenCanvas가 없는 브라우저): 분석용 createImageBitmap 호출부터 그 비트맵을 닫을 때까지
// 미리보기는 HTMLImageElement로 디코딩하므로 기록하지 않는다.

declare global {
  interface Window {
    analysisDecodes: { live: string[]; maxLive: number; overlaps: string[][] }
  }
}

test.describe.configure({ timeout: 120_000 })

async function recordAnalysisDecodes(page: Page) {
  await page.addInitScript(() => {
    const state: Window['analysisDecodes'] = { live: [], maxLive: 0, overlaps: [] }
    window.analysisDecodes = state
    const begin = (name: string) => {
      if (state.live.length > 0) state.overlaps.push([...state.live, name])
      state.live.push(name)
      state.maxLive = Math.max(state.maxLive, state.live.length)
    }
    const end = (name: string) => {
      const index = state.live.indexOf(name)
      if (index !== -1) state.live.splice(index, 1)
    }

    const jobNames = new Map<unknown, string>()
    const NativeWorker = window.Worker
    window.Worker = class extends NativeWorker {
      constructor(scriptURL: string | URL, options?: WorkerOptions) {
        super(scriptURL, options)
        this.addEventListener('message', (event: MessageEvent<{ jobId?: unknown }>) => {
          const name = jobNames.get(event.data?.jobId)
          if (name === undefined) return
          jobNames.delete(event.data.jobId)
          end(name)
        })
      }

      override postMessage(message: unknown, transfer?: Transferable[] | StructuredSerializeOptions) {
        const request = message as { kind?: string; jobId?: unknown; file?: File } | null
        if (request?.kind === 'file' && request.file) {
          jobNames.set(request.jobId, request.file.name)
          begin(request.file.name)
        }
        super.postMessage(message, transfer as Transferable[])
      }
    }

    const nativeCreateImageBitmap = window.createImageBitmap.bind(window)
    window.createImageBitmap = (async (...args: Parameters<typeof createImageBitmap>) => {
      const source = args[0]
      const name = source instanceof File ? source.name : 'unknown'
      begin(name)
      try {
        const bitmap = await nativeCreateImageBitmap(...args)
        const close = bitmap.close.bind(bitmap)
        bitmap.close = () => {
          close()
          end(name)
        }
        return bitmap
      } catch (error) {
        end(name)
        throw error
      }
    }) as typeof createImageBitmap
  })
}

// 무늬가 있는 JPEG를 브라우저 캔버스로 만든다. 같은 seed면 같은 그림이다.
async function encodeJpeg(page: Page, width: number, height: number, seed: number): Promise<ByteArray> {
  const base64 = await page.evaluate(
    async ([canvasWidth, canvasHeight, initialSeed]) => {
      let state = initialSeed
      const random = () => {
        state = (state + 0x6d2b79f5) | 0
        let value = Math.imul(state ^ (state >>> 15), 1 | state)
        value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value
        return ((value ^ (value >>> 14)) >>> 0) / 4294967296
      }
      const canvas = document.createElement('canvas')
      canvas.width = canvasWidth
      canvas.height = canvasHeight
      const context = canvas.getContext('2d')
      if (!context) throw new Error('2D canvas is unavailable')
      context.fillStyle = '#808080'
      context.fillRect(0, 0, canvasWidth, canvasHeight)
      for (let index = 0; index < 300; index += 1) {
        context.fillStyle = `hsl(${Math.floor(random() * 360)}, 60%, ${Math.floor(20 + random() * 60)}%)`
        context.fillRect(random() * canvasWidth, random() * canvasHeight, 40 + random() * canvasWidth * 0.1, 40 + random() * canvasHeight * 0.1)
      }
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.85))
      canvas.width = 0
      canvas.height = 0
      if (!blob) throw new Error('JPEG encoding failed')
      return new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '')
        reader.onerror = () => reject(reader.error)
        reader.readAsDataURL(blob)
      })
    },
    [width, height, seed] as const,
  )
  return Uint8Array.from(Buffer.from(base64, 'base64'))
}

// 같은 브라우저가 이 파일을 미리보기(HTMLImageElement)와 분석(createImageBitmap)에서 각각 어떤 크기로 디코딩하는지 확인한다.
async function measureDecodedSizes(page: Page, bytes: ByteArray) {
  return page.evaluate(async (base64) => {
    const binary = atob(base64)
    const blob = new Blob([Uint8Array.from(binary, (character) => character.charCodeAt(0))], { type: 'image/jpeg' })
    const url = URL.createObjectURL(blob)
    try {
      const image = new Image()
      image.src = url
      await image.decode()
      const bitmap = await createImageBitmap(blob)
      const sizes = { natural: [image.naturalWidth, image.naturalHeight], bitmap: [bitmap.width, bitmap.height] }
      bitmap.close()
      return sizes
    } finally {
      URL.revokeObjectURL(url)
    }
  }, Buffer.from(bytes).toString('base64'))
}

// 앱 페이지와 별도인 빈 페이지에서 사진을 만들고 잰다(앱의 디코딩 기록에 섞이지 않게).
async function withStudio<T>(page: Page, work: (studio: Page) => Promise<T>): Promise<T> {
  const studio = await page.context().newPage()
  try {
    return await work(studio)
  } finally {
    await studio.close()
  }
}

const jpeg = (name: string, bytes: ByteArray) => ({ name, mimeType: 'image/jpeg', buffer: Buffer.from(bytes) })
const fileInput = (page: Page) => page.getByTestId('photo-file-input')
const photo = (page: Page, name: string) => page.getByRole('img', { name, exact: true })
const galleryHeading = (page: Page, count: number) => page.getByRole('heading', { level: 2, name: `선택한 사진 ${count}장` })

async function waitForAnalyses(page: Page, names: readonly string[]) {
  for (const name of names) await expect(photo(page, name)).not.toHaveAccessibleDescription('흐림 확인 중', { timeout: 90_000 })
}

const decodes = (page: Page) => page.evaluate(() => window.analysisDecodes)

test('analyzes two large photos one at a time when their EXIF resolution makes them look small, and keeps their display size', async ({
  page,
  browserName,
}) => {
  // 6000×4000(24 MP) JPEG에 144dpi와 그 해상도로 줄인 화소 크기(3000×2000)를 EXIF로 적는다. 그림은 서로 다르다.
  const exif = exifResolutionSegment({ dpi: 144, pixelWidth: 3000, pixelHeight: 2000 })
  const { first, second, sizes } = await withStudio(page, async (studio) => {
    const first = insertAfterJpegStart(await encodeJpeg(studio, 6000, 4000, 1), exif)
    const second = insertAfterJpegStart(await encodeJpeg(studio, 6000, 4000, 2), exif)
    return { first, second, sizes: await measureDecodedSizes(studio, first) }
  })
  expect(sizes.bitmap).toEqual([6000, 4000])
  // Chromium은 HTML 명세의 밀도 보정으로 표시 크기를 줄인다. 이 테스트가 실제로 그 경우를 다루는지 먼저 확인한다.
  if (browserName === 'chromium') expect(sizes.natural).toEqual([3000, 2000])
  test.info().annotations.push({ type: 'preview size', description: `${sizes.natural.join('×')} (decoded ${sizes.bitmap.join('×')})` })

  await recordAnalysisDecodes(page)
  await page.goto('/')
  await fileInput(page).setInputFiles([jpeg('density-1.jpg', first), jpeg('density-2.jpg', second)])
  await expect(galleryHeading(page, 2)).toBeVisible({ timeout: 60_000 })
  await waitForAnalyses(page, ['density-1.jpg', 'density-2.jpg'])

  const recorded = await decodes(page)
  expect(recorded.overlaps).toEqual([])
  expect(recorded.maxLive).toBe(1)
  // 화면 표시 크기는 브라우저가 알려 준 미리보기 크기 그대로다.
  for (const name of ['density-1.jpg', 'density-2.jpg']) {
    await expect(photo(page, name)).toHaveAttribute('width', String(sizes.natural[0]))
    await expect(photo(page, name)).toHaveAttribute('height', String(sizes.natural[1]))
  }
})

test('still analyzes two ordinary 12 MP photos together', async ({ page }) => {
  const { first, second, sizes } = await withStudio(page, async (studio) => {
    const first = await encodeJpeg(studio, 4000, 3000, 3)
    const second = await encodeJpeg(studio, 4000, 3000, 4)
    return { first, second, sizes: await measureDecodedSizes(studio, first) }
  })
  expect(sizes).toEqual({ natural: [4000, 3000], bitmap: [4000, 3000] })

  await recordAnalysisDecodes(page)
  await page.goto('/')
  await fileInput(page).setInputFiles([jpeg('ordinary-1.jpg', first), jpeg('ordinary-2.jpg', second)])
  await expect(galleryHeading(page, 2)).toBeVisible({ timeout: 60_000 })
  await waitForAnalyses(page, ['ordinary-1.jpg', 'ordinary-2.jpg'])

  const recorded = await decodes(page)
  expect(recorded.maxLive).toBe(2)
  for (const name of ['ordinary-1.jpg', 'ordinary-2.jpg']) {
    await expect(photo(page, name)).toHaveAttribute('width', '4000')
    await expect(photo(page, name)).toHaveAttribute('height', '3000')
  }
})

test('adds a photo whose size cannot be read from its structure and analyzes it alone, and handles HEIC safely', async ({ page }) => {
  // 브라우저가 건너뛰는 64 KB 응용 세그먼트 17개로 프레임 헤더를 판독 읽기 제한(16회) 밖으로 민다. 브라우저는 그대로 디코딩한다.
  const padding = Array.from({ length: 17 }, () => paddingSegment(65_533))
  const { unreadable, ordinary, sizes } = await withStudio(page, async (studio) => {
    const unreadable = insertAfterJpegStart(await encodeJpeg(studio, 4000, 3000, 5), ...padding)
    const ordinary = await encodeJpeg(studio, 4000, 3000, 6)
    return { unreadable, ordinary, sizes: await measureDecodedSizes(studio, unreadable) }
  })
  expect(sizes).toEqual({ natural: [4000, 3000], bitmap: [4000, 3000] })
  const heic = {
    name: 'IMG_0001.HEIC',
    mimeType: 'image/heic',
    buffer: readFileSync(fileURLToPath(new URL('./fixtures/sunrise.heic', import.meta.url))),
  }

  await recordAnalysisDecodes(page)
  await page.goto('/')
  const heicDecodable = await page.evaluate(async (base64) => {
    const binary = atob(base64)
    const url = URL.createObjectURL(new Blob([Uint8Array.from(binary, (character) => character.charCodeAt(0))], { type: 'image/heic' }))
    const image = new Image()
    image.src = url
    try {
      await image.decode()
      return image.naturalWidth > 0
    } catch {
      return false
    } finally {
      URL.revokeObjectURL(url)
    }
  }, heic.buffer.toString('base64'))

  await fileInput(page).setInputFiles([jpeg('unreadable-structure.jpg', unreadable), jpeg('ordinary.jpg', ordinary), heic])
  const added = heicDecodable ? ['unreadable-structure.jpg', 'ordinary.jpg', 'IMG_0001.HEIC'] : ['unreadable-structure.jpg', 'ordinary.jpg']
  await expect(galleryHeading(page, added.length)).toBeVisible({ timeout: 60_000 })
  if (!heicDecodable) {
    // HEIC를 열지 못하는 브라우저는 기존처럼 안내하고 나머지 사진을 계속 처리한다.
    await expect(page.getByRole('region', { name: '추가하지 않은 파일 1개' })).toContainText('IMG_0001.HEIC')
  }
  await waitForAnalyses(page, added)

  const recorded = await decodes(page)
  // 크기를 모르는 사진은 다른 사진과 함께 디코딩하지 않는다.
  expect(recorded.overlaps.filter((names) => names.includes('unreadable-structure.jpg'))).toEqual([])
  await expect(photo(page, 'unreadable-structure.jpg')).toHaveAttribute('width', '4000')
})

// 실제 이미지 파일(E2E 고정 파일)의 구조 판독. 브라우저와 무관한 순수 판독이므로 Node에서 한 번만 확인한다.
test('reads the decode size of the real JPEG, PNG, WebP and HEIC test images from their structure', async () => {
  test.skip(test.info().project.name !== 'desktop-chromium', '브라우저와 무관한 판독이라 한 프로젝트에서만 확인한다')
  const fixture = (name: string, type: string) =>
    new File([readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)))], name, { type })
  await expect(readImageDecodeSize(fixture('sunrise.jpg', 'image/jpeg'))).resolves.toEqual({ width: 160, height: 120 })
  await expect(readImageDecodeSize(fixture('forest.png', 'image/png'))).resolves.toEqual({ width: 120, height: 160 })
  await expect(readImageDecodeSize(fixture('ocean.webp', 'image/webp'))).resolves.toEqual({ width: 160, height: 160 })
  // Windows HEIF 확장이 만든 HEIC(대표 이미지가 grid가 아닌 단일 hvc1 항목)
  await expect(readImageDecodeSize(fixture('sunrise.heic', 'image/heic'))).resolves.toEqual({ width: 160, height: 120 })
})
