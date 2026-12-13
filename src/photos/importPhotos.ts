import { createPhotoThumbnail, type PhotoThumbnail } from './createPhotoThumbnail.ts'
import { haveSameBytes } from './haveSameBytes.ts'
import { readImageDecodeSize, toAnalysisDecodePixels, type ImageDecodeSize } from './imageDecodeSize.ts'
import { detectImageFormat, type SupportedImageFormat } from './imageFormat.ts'
import { releasePhoto, type Photo } from './photo.ts'

// heif-undecodable: HEIC·HEIF로 확인했지만 이 브라우저가 디코딩하지 못한 사진(브라우저 미지원 또는 손상)
export type SkipReason = 'unsupported-format' | 'heif-undecodable' | 'unreadable' | 'duplicate'

export interface SkippedFile {
  readonly fileName: string
  readonly reason: SkipReason
}

export interface ImportPhotosResult {
  readonly added: Photo[]
  readonly skipped: SkippedFile[]
}

export interface ImportPhotosOptions {
  createThumbnail?: (file: Blob) => Promise<PhotoThumbnail>
  // 분석 디코딩 비용을 정하려고 원본 파일 구조에서 화소 크기를 읽는다. 읽지 못하면 null이다.
  readDecodeSize?: (file: Blob) => Promise<ImageDecodeSize | null>
  onProgress?: (processed: number, total: number) => void
  // 중단되면 이미 만든 미리보기를 해제하고 빈 결과를 돌려준다.
  signal?: AbortSignal
}

type ReadPhotoOutcome = { kind: 'added'; photo: Photo } | { kind: 'skipped'; reason: SkipReason }

let lastPhotoId = 0

// crypto.randomUUID는 보안 컨텍스트에서만 동작하므로 세션 안에서만 유일한 순번을 사용한다.
function createPhotoId(): string {
  lastPhotoId += 1
  return `photo-${lastPhotoId}`
}

// 중복 기준: 바이트가 완전히 같은 파일. 이름이 달라도 내용이 같으면 중복이고, 이름이 같아도 내용이 다르면 다른 사진이다.
// 비교하는 동안에도 사진이 목록에서 제거될 수 있으므로 일치한 대상이 아직 목록에 있는지 비교 후 다시 확인한다.
async function isDuplicate(file: File, getKnownSources: () => readonly File[]): Promise<boolean> {
  for (const known of getKnownSources()) {
    try {
      if ((await haveSameBytes(file, known)) && getKnownSources().includes(known)) return true
    } catch {
      // 비교 대상을 읽지 못하면 중복으로 단정하지 않는다. 새 파일 자체의 손상 여부는 미리보기 생성에서 확인한다.
    }
  }
  return false
}

// 구조를 읽지 못해도 사진은 추가한다. 디코딩 비용을 모르는 사진은 분석 큐에서 혼자 분석한다.
async function readDecodeSizeSafely(
  file: File,
  readDecodeSize: (file: Blob) => Promise<ImageDecodeSize | null>,
): Promise<ImageDecodeSize | null> {
  try {
    return await readDecodeSize(file)
  } catch {
    return null
  }
}

async function readPhoto(
  file: File,
  getKnownSources: () => readonly File[],
  createThumbnail: (file: Blob) => Promise<PhotoThumbnail>,
  readDecodeSize: (file: Blob) => Promise<ImageDecodeSize | null>,
): Promise<ReadPhotoOutcome> {
  let format: SupportedImageFormat | null = null
  try {
    format = await detectImageFormat(file)
    if (!format) return { kind: 'skipped', reason: 'unsupported-format' }

    if (await isDuplicate(file, getKnownSources)) return { kind: 'skipped', reason: 'duplicate' }

    // 원본 File을 그대로 디코딩해 표시용 미리보기만 만든다. HEIC도 원본을 변환하거나 대신 저장하지 않는다.
    const thumbnail = await createThumbnail(file)
    // 미리보기를 만든 사진만 원본 앞부분을 읽어 분석 디코딩 크기를 정한다. 원본을 다시 디코딩하지 않는다.
    const decodeSize = await readDecodeSizeSafely(file, readDecodeSize)
    return {
      kind: 'added',
      photo: {
        id: createPhotoId(),
        source: file,
        format,
        width: thumbnail.width,
        height: thumbnail.height,
        decodePixels: toAnalysisDecodePixels(decodeSize, thumbnail.width, thumbnail.height),
        thumbnailUrl: URL.createObjectURL(thumbnail.blob),
      },
    }
  } catch {
    // 파일 내용이나 오류 상세(메타데이터 포함)는 기록하지 않고 사유만 남긴다.
    // HEIC는 브라우저마다 디코딩 지원이 달라 손상 여부와 구분하지 않고 따로 안내한다.
    return { kind: 'skipped', reason: format === 'heif' ? 'heif-undecodable' : 'unreadable' }
  }
}

// 메모리 사용량을 제한하기 위해 파일을 한 장씩 순서대로 처리한다.
// 가져오는 동안에도 사용자가 사진을 제거할 수 있으므로 기존 목록은 getExistingPhotos로 필요할 때마다 다시 읽는다.
export async function importPhotos(
  files: readonly File[],
  getExistingPhotos: () => readonly Photo[],
  { createThumbnail = createPhotoThumbnail, readDecodeSize = readImageDecodeSize, onProgress, signal }: ImportPhotosOptions = {},
): Promise<ImportPhotosResult> {
  const added: Photo[] = []
  const skipped: SkippedFile[] = []
  const getKnownSources = () => [...getExistingPhotos(), ...added].map((photo) => photo.source)

  for (const [index, file] of files.entries()) {
    if (signal?.aborted) break

    const outcome = await readPhoto(file, getKnownSources, createThumbnail, readDecodeSize)
    if (outcome.kind === 'added') {
      added.push(outcome.photo)
    } else {
      skipped.push({ fileName: file.name, reason: outcome.reason })
    }
    onProgress?.(index + 1, files.length)
  }

  if (signal?.aborted) {
    added.forEach(releasePhoto)
    return { added: [], skipped: [] }
  }

  return { added, skipped }
}
