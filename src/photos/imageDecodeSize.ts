import { toDecodeCost } from './decodeBudget.ts'
import { detectImageFormatFromBytes } from './imageFormat.ts'

// 분석할 때 원본을 디코딩하는 화소 크기를 파일 구조(머리 부분)에서 읽는다. 원본은 읽기만 하고 디코딩하지 않는다.
// 화면 표시 크기(HTMLImageElement의 naturalWidth·naturalHeight)는 브라우저가 EXIF 해상도로 보정할 수 있어
// (HTML 명세의 밀도 보정) 분석 디코딩(createImageBitmap) 크기와 다를 수 있으므로 디코딩 비용에는 이 값을 쓴다.
//
// 형식은 확장자·MIME이 아니라 내용으로 정한다(detectImageFormatFromBytes). 읽기 범위·횟수·누적 바이트와 반복 수를 제한하고,
// 구조가 불완전하거나 모호하면 추측하지 않고 null을 돌려준다. null인 사진은 디코딩 비용을 모르는 사진으로 혼자 분석한다.
// 형식별 기준:
// - JPEG: 세그먼트 길이를 따라 첫 프레임 헤더(SOF)까지 읽는다. 계층형·DNL·SOF 중복은 null.
// - PNG: 첫 청크 IHDR(길이·값·CRC 확인).
// - WebP: 단순 형식(VP8·VP8L)과 확장 형식(VP8X 캔버스와 실제 이미지 크기가 같을 때만). 애니메이션은 null.
// - HEIF: 대표 이미지(pitm)에 연결된 크기 속성(ispe)이 정확히 하나일 때만. grid는 grid 자신의 ispe(출력 크기)를 쓴다.
// 주 이미지 외의 보조 이미지(HDR 게인맵, 깊이 지도, JPEG 뒤의 추가 이미지 등)는 브라우저가 분석 디코딩하지 않는다고 보고 넣지 않는다.

export interface ImageDecodeSize {
  readonly width: number
  readonly height: number
}

// 판독이 읽는 원본. [start, end) 구간의 바이트를 돌려준다.
export interface ByteRangeSource {
  readonly size: number
  read(start: number, end: number): Promise<Uint8Array>
}

export const DECODE_SIZE_READ_LIMITS = {
  // 첫 읽기와 이후 한 번에 읽는 기본 크기
  firstReadBytes: 64 * 1024,
  // 이 위치를 넘는 바이트는 읽지 않는다.
  scanBytes: 4 * 1024 * 1024,
  maxReads: 16,
  // 읽은 바이트의 합(같은 구간을 다시 읽은 것도 포함). 64 KB 15회와 HEIF 메타데이터 1 MB를 넘지 않는다.
  maxTotalReadBytes: 2 * 1024 * 1024,
  // JPEG 세그먼트, WebP 청크, HEIF 최상위 상자 수
  maxSegments: 256,
  // JPEG 표식 앞 채움 바이트(0xFF) 합
  maxFillBytes: 1024,
  maxHeifMetaBytes: 1024 * 1024,
} as const

const LIMITS = DECODE_SIZE_READ_LIMITS

export async function readImageDecodeSize(file: Blob): Promise<ImageDecodeSize | null> {
  return readDecodeSizeFrom({
    size: file.size,
    read: async (start, end) => new Uint8Array(await file.slice(start, end).arrayBuffer()),
  })
}

// 읽기 실패를 포함한 모든 오류는 null이다(사진 가져오기를 실패시키지 않는다).
export async function readDecodeSizeFrom(source: ByteRangeSource): Promise<ImageDecodeSize | null> {
  try {
    const reader = createLimitedReader(source)
    const head = await reader.bytesAt(0, Math.min(source.size, LIMITS.firstReadBytes))
    if (!head) return null
    switch (detectImageFormatFromBytes(head)) {
      case 'jpeg':
        return await readJpegSize(reader)
      case 'png':
        return readPngSize(head)
      case 'webp':
        return await readWebpSize(reader)
      case 'heif':
        return await readHeifSize(reader)
      default:
        return null
    }
  } catch {
    return null
  }
}

// 분석 디코딩 비용(화소 수). 구조에서 읽은 크기가 있을 때만 정하고, 표시 크기가 더 크면 그 값을 쓴다
// (판독이 실제보다 작게 읽는 경우에 대비). 구조를 읽지 못했거나 곱이 안전한 정수를 넘으면 null이다.
export function toAnalysisDecodePixels(header: ImageDecodeSize | null, displayWidth: number, displayHeight: number): number | null {
  if (!header) return null
  const headerPixels = toDecodeCost(header.width, header.height)
  if (headerPixels === null) return null
  return Math.max(headerPixels, toDecodeCost(displayWidth, displayHeight) ?? 0)
}

interface LimitedReader {
  readonly size: number
  // offset부터 length바이트. 제한을 넘거나 파일 끝을 넘으면 null이다. 마지막으로 읽은 구간 안이면 다시 읽지 않는다.
  bytesAt(offset: number, length: number): Promise<Uint8Array | null>
}

function createLimitedReader(source: ByteRangeSource): LimitedReader {
  let window: Uint8Array = new Uint8Array(0)
  let windowStart = 0
  let reads = 0
  let totalBytes = 0
  return {
    size: source.size,
    async bytesAt(offset, length) {
      const end = offset + length
      if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(end) || offset < 0 || length < 0) return null
      if (end > source.size || end > LIMITS.scanBytes) return null
      if (offset >= windowStart && end <= windowStart + window.length) {
        return window.subarray(offset - windowStart, end - windowStart)
      }
      const readEnd = Math.min(Math.max(end, offset + LIMITS.firstReadBytes), source.size, LIMITS.scanBytes)
      if (reads >= LIMITS.maxReads || totalBytes + (readEnd - offset) > LIMITS.maxTotalReadBytes) return null
      reads += 1
      totalBytes += readEnd - offset
      const chunk = await source.read(offset, readEnd)
      if (chunk.length !== readEnd - offset) return null
      window = chunk
      windowStart = offset
      return chunk.subarray(0, length)
    },
  }
}

const u16be = (bytes: Uint8Array, offset: number) => bytes[offset]! * 0x100 + bytes[offset + 1]!
const u24be = (bytes: Uint8Array, offset: number) => bytes[offset]! * 0x10000 + u16be(bytes, offset + 1)
const u32be = (bytes: Uint8Array, offset: number) => bytes[offset]! * 0x1000000 + u24be(bytes, offset + 1)
const u16le = (bytes: Uint8Array, offset: number) => bytes[offset]! + bytes[offset + 1]! * 0x100
const u24le = (bytes: Uint8Array, offset: number) => u16le(bytes, offset) + bytes[offset + 2]! * 0x10000
const u32le = (bytes: Uint8Array, offset: number) => u24le(bytes, offset) + bytes[offset + 3]! * 0x1000000
const fourcc = (bytes: Uint8Array, offset: number) =>
  String.fromCharCode(bytes[offset]!, bytes[offset + 1]!, bytes[offset + 2]!, bytes[offset + 3]!)

// ---------- JPEG ----------

// 한 장의 크기를 정하는 프레임: 기본·확장·진행형·무손실(허프만), 순차·진행형(산술)
const JPEG_FRAME_MARKERS = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc9, 0xca, 0xcb])
// 프레임 앞에서 길이로 건너뛰는 세그먼트: DHT, DAC, DQT, DRI, APP0~15, COM
const isSkippedJpegSegment = (marker: number) =>
  marker === 0xc4 || marker === 0xcc || marker === 0xdb || marker === 0xdd || (marker >= 0xe0 && marker <= 0xef) || marker === 0xfe
const JPEG_START_OF_SCAN = 0xda
// 스캔 머리의 성분 수(Ns)는 1~4이고 길이는 6 + 2·Ns다(T.81 B.2.3).
const JPEG_MAX_SCAN_COMPONENTS = 4

// 첫 스캔(SOS)까지 세그먼트를 따라가며 프레임 헤더를 하나만 찾는다. 그 밖의 표식(계층형 프레임·DHP·EXP·DNL·RST·SOI·EOI·예약)이나
// 프레임 중복, 스캔 전 파일 끝은 디코더가 거부하거나 크기를 하나로 정할 수 없는 구조이므로 null이다.
// 스캔 머리가 잘렸거나 길이가 성분 수와 맞지 않아도 null이다. 압축 데이터와 EOI는 확인하지 않는다(파일 전체 검사가 아니다).
async function readJpegSize(reader: LimitedReader): Promise<ImageDecodeSize | null> {
  let offset = 2
  let fillBytes = 0
  let frame: ImageDecodeSize | null = null
  for (let segment = 0; segment < LIMITS.maxSegments; segment += 1) {
    let marker: number
    for (;;) {
      const pair = await reader.bytesAt(offset, 2)
      if (!pair || pair[0] !== 0xff) return null
      if (pair[1] !== 0xff) {
        marker = pair[1]!
        offset += 2
        break
      }
      fillBytes += 1
      if (fillBytes > LIMITS.maxFillBytes) return null
      offset += 1
    }
    if (marker === JPEG_START_OF_SCAN) return frame && (await hasCompleteScanHeader(reader, offset)) ? frame : null
    const isFrame = JPEG_FRAME_MARKERS.has(marker)
    if (!isFrame && !isSkippedJpegSegment(marker)) return null

    const lengthBytes = await reader.bytesAt(offset, 2)
    if (!lengthBytes) return null
    const length = u16be(lengthBytes, 0)
    if (length < 2) return null
    if (isFrame) {
      if (frame || length < 8) return null
      const header = await reader.bytesAt(offset, 8)
      if (!header) return null
      const height = u16be(header, 3)
      const width = u16be(header, 5)
      const components = header[7]!
      // 높이 0은 DNL 세그먼트로 나중에 알리는 구조다.
      if (components === 0 || length !== 8 + 3 * components || width === 0 || height === 0) return null
      frame = { width, height }
    }
    offset += length
  }
  return null
}

// offset은 스캔 머리의 길이 필드 위치다.
async function hasCompleteScanHeader(reader: LimitedReader, offset: number): Promise<boolean> {
  const start = await reader.bytesAt(offset, 3)
  if (!start) return false
  const length = u16be(start, 0)
  const components = start[2]!
  if (components === 0 || components > JPEG_MAX_SCAN_COMPONENTS || length !== 6 + 2 * components) return false
  return (await reader.bytesAt(offset, length)) !== null
}

// ---------- PNG ----------

// 색 형식별로 허용되는 비트 깊이
const PNG_BIT_DEPTHS: Readonly<Record<number, readonly number[]>> = {
  0: [1, 2, 4, 8, 16],
  2: [8, 16],
  3: [1, 2, 4, 8],
  4: [8, 16],
  6: [8, 16],
}
const PNG_MAX_DIMENSION = 0x7fffffff

function readPngSize(head: Uint8Array): ImageDecodeSize | null {
  // 서명 8 · 길이 4 · "IHDR" 4 · 내용 13 · CRC 4
  if (head.length < 33 || u32be(head, 8) !== 13 || fourcc(head, 12) !== 'IHDR') return null
  const width = u32be(head, 16)
  const height = u32be(head, 20)
  const bitDepth = head[24]!
  const colorType = head[25]!
  if (!PNG_BIT_DEPTHS[colorType]?.includes(bitDepth)) return null
  if (head[26] !== 0 || head[27] !== 0 || head[28]! > 1) return null
  if (crc32(head.subarray(12, 29)) !== u32be(head, 29)) return null
  if (width === 0 || height === 0 || width > PNG_MAX_DIMENSION || height > PNG_MAX_DIMENSION) return null
  return { width, height }
}

let crcTable: Uint32Array | null = null

function crc32(bytes: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256)
    for (let index = 0; index < 256; index += 1) {
      let value = index
      for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
      crcTable[index] = value >>> 0
    }
  }
  let crc = 0xffffffff
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 0xff]! ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

// ---------- WebP ----------

const WEBP_ANIMATION_FLAG = 0x02
const VP8X_PAYLOAD_BYTES = 10

async function readWebpSize(reader: LimitedReader): Promise<ImageDecodeSize | null> {
  const riff = await reader.bytesAt(0, 12)
  if (!riff) return null
  const riffEnd = 8 + u32le(riff, 4)
  // RIFF 크기가 파일보다 크면 잘린 파일이다.
  if (riffEnd < 12 + 8 || riffEnd > reader.size) return null

  let offset = 12
  let canvas: ImageDecodeSize | null = null
  for (let chunk = 0; chunk < LIMITS.maxSegments; chunk += 1) {
    if (offset + 8 > riffEnd) return null
    const header = await reader.bytesAt(offset, 8)
    if (!header) return null
    const type = fourcc(header, 0)
    const size = u32le(header, 4)
    const dataStart = offset + 8
    const dataEnd = dataStart + size
    // 홀수 길이 청크는 채움 1바이트까지 RIFF 범위 안에 있어야 한다. 채움 값은 확인하지 않는다.
    const paddedEnd = dataEnd + (size % 2)
    if (paddedEnd > riffEnd) return null

    if (type === 'VP8 ' || type === 'VP8L') {
      const data = await reader.bytesAt(dataStart, Math.min(size, 10))
      if (!data) return null
      const image = type === 'VP8 ' ? readVp8Size(data, size) : readVp8lSize(data)
      if (!image || !canvas) return image
      // 확장 형식의 캔버스와 실제 이미지 크기가 다르면 디코더가 거부한다.
      return image.width === canvas.width && image.height === canvas.height ? canvas : null
    }
    if (chunk === 0) {
      if (type !== 'VP8X' || size !== VP8X_PAYLOAD_BYTES) return null
      const data = await reader.bytesAt(dataStart, VP8X_PAYLOAD_BYTES)
      if (!data || data[0]! & WEBP_ANIMATION_FLAG) return null
      canvas = { width: u24le(data, 4) + 1, height: u24le(data, 7) + 1 }
    } else if (type === 'ANIM' || type === 'ANMF') {
      return null
    }
    // ICCP·ALPH·EXIF·XMP 등은 건너뛴다.
    offset = paddedEnd
  }
  return null
}

// 손실 압축 키 프레임 머리(libwebp의 VP8GetInfo와 같은 확인)
function readVp8Size(data: Uint8Array, chunkSize: number): ImageDecodeSize | null {
  if (data.length < 10) return null
  const tag = u24le(data, 0)
  const keyFrame = (tag & 1) === 0
  const profile = (tag >>> 1) & 7
  const shown = ((tag >>> 4) & 1) === 1
  const partitionLength = tag >>> 5
  if (!keyFrame || profile > 3 || !shown || partitionLength >= chunkSize) return null
  if (data[3] !== 0x9d || data[4] !== 0x01 || data[5] !== 0x2a) return null
  const width = u16le(data, 6) & 0x3fff
  const height = u16le(data, 8) & 0x3fff
  return width === 0 || height === 0 ? null : { width, height }
}

// 무손실 압축 머리: 서명 0x2F, 폭-1·높이-1 각 14비트, 알파 1비트, 버전 3비트(0만 정의됨)
function readVp8lSize(data: Uint8Array): ImageDecodeSize | null {
  if (data.length < 5 || data[0] !== 0x2f) return null
  const bits = u32le(data, 1)
  if (Math.floor(bits / 2 ** 29) !== 0) return null
  return { width: (bits & 0x3fff) + 1, height: Math.floor(bits / 2 ** 14) % 2 ** 14 + 1 }
}

// ---------- HEIF ----------

interface IsoBox {
  readonly type: string
  readonly body: Uint8Array
}

// 최상위 상자를 크기로 건너뛰며 meta 상자를 찾는다. ftyp은 형식 판별에서 확인했다.
async function readHeifSize(reader: LimitedReader): Promise<ImageDecodeSize | null> {
  let offset = 0
  for (let box = 0; box < LIMITS.maxSegments && offset < reader.size; box += 1) {
    const header = await reader.bytesAt(offset, Math.min(16, reader.size - offset))
    if (!header || header.length < 8) return null
    let size = u32be(header, 0)
    const type = fourcc(header, 4)
    let headerSize = 8
    if (size === 1) {
      if (header.length < 16) return null
      const high = u32be(header, 8)
      // 안전한 정수(2^53) 이상은 다루지 않는다.
      if (high >= 0x200000) return null
      size = high * 2 ** 32 + u32be(header, 12)
      headerSize = 16
    } else if (size === 0) {
      size = reader.size - offset
    }
    if (size < headerSize || offset + size > reader.size) return null
    if (type === 'meta') {
      if (size > LIMITS.maxHeifMetaBytes) return null
      const meta = await reader.bytesAt(offset, size)
      return meta ? readHeifMeta(meta.subarray(headerSize)) : null
    }
    offset += size
  }
  return null
}

// 컨테이너 안의 상자 목록. 크기가 0이거나 머리보다 작거나 부모를 넘으면 잘못된 구조다.
function readChildBoxes(bytes: Uint8Array): IsoBox[] | null {
  const boxes: IsoBox[] = []
  let offset = 0
  while (offset < bytes.length) {
    if (offset + 8 > bytes.length) return null
    let size = u32be(bytes, offset)
    const type = fourcc(bytes, offset + 4)
    let headerSize = 8
    if (size === 1) {
      if (offset + 16 > bytes.length || u32be(bytes, offset + 8) !== 0) return null
      size = u32be(bytes, offset + 12)
      headerSize = 16
    }
    if (size < headerSize || offset + size > bytes.length) return null
    boxes.push({ type, body: bytes.subarray(offset + headerSize, offset + size) })
    offset += size
  }
  return boxes
}

const only = (boxes: readonly IsoBox[], type: string): IsoBox | null => {
  const matches = boxes.filter((box) => box.type === type)
  return matches.length === 1 ? matches[0]! : null
}

// meta(FullBox 버전 0) → hdlr 'pict' · pitm · iprp(ipco 하나, ipma 하나 이상)
function readHeifMeta(meta: Uint8Array): ImageDecodeSize | null {
  if (meta.length < 4 || meta[0] !== 0) return null
  const boxes = readChildBoxes(meta.subarray(4))
  if (!boxes) return null
  const handler = only(boxes, 'hdlr')
  if (!handler || handler.body.length < 12 || fourcc(handler.body, 8) !== 'pict') return null
  const primaryBox = only(boxes, 'pitm')
  const primary = primaryBox ? readPrimaryItemId(primaryBox.body) : null
  const propertiesBox = only(boxes, 'iprp')
  if (primary === null || !propertiesBox) return null

  const propertyBoxes = readChildBoxes(propertiesBox.body)
  if (!propertyBoxes) return null
  const container = only(propertyBoxes, 'ipco')
  const properties = container ? readChildBoxes(container.body) : null
  const associationBoxes = propertyBoxes.filter((box) => box.type === 'ipma')
  if (!properties || associationBoxes.length === 0) return null

  // 대표 이미지는 연결 목록 전체에서 한 번만 나와야 한다.
  let associated: number[] | null = null
  for (const box of associationBoxes) {
    const found = readAssociations(box.body, primary)
    if (!found) return null
    for (const indices of found) {
      if (associated) return null
      associated = indices
    }
  }
  if (!associated) return null

  const sizes: IsoBox[] = []
  for (const index of associated) {
    // 0은 '속성 없음'이다. 목록 밖 번호는 잘못된 구조다.
    if (index === 0) continue
    const property = properties[index - 1]
    if (!property) return null
    if (property.type === 'ispe') sizes.push(property)
  }
  // 대표 이미지 자신의 크기 속성이 없으면(grid의 타일에만 있는 경우 포함) 다른 항목 크기로 추측하지 않는다.
  if (sizes.length !== 1) return null
  const ispe = sizes[0]!.body
  if (ispe.length < 12 || ispe[0] !== 0) return null
  const width = u32be(ispe, 4)
  const height = u32be(ispe, 8)
  return width === 0 || height === 0 ? null : { width, height }
}

function readPrimaryItemId(body: Uint8Array): number | null {
  const version = body[0]
  if (version === 0 && body.length >= 6) return u16be(body, 4)
  if (version === 1 && body.length >= 8) return u32be(body, 4)
  return null
}

// ipma에서 itemId에 연결된 속성 번호 목록들. 구조가 잘못되면 null이다.
function readAssociations(body: Uint8Array, itemId: number): number[][] | null {
  if (body.length < 8) return null
  const version = body[0]!
  if (version > 1) return null
  const wideIndices = (u24be(body, 1) & 1) === 1
  const entryCount = u32be(body, 4)
  const idBytes = version === 0 ? 2 : 4
  const indexBytes = wideIndices ? 2 : 1
  const found: number[][] = []
  let offset = 8
  for (let entry = 0; entry < entryCount; entry += 1) {
    if (offset + idBytes + 1 > body.length) return null
    const id = idBytes === 2 ? u16be(body, offset) : u32be(body, offset)
    const count = body[offset + idBytes]!
    offset += idBytes + 1
    if (offset + count * indexBytes > body.length) return null
    if (id === itemId) {
      const indices: number[] = []
      for (let index = 0; index < count; index += 1) {
        indices.push(wideIndices ? u16be(body, offset + index * 2) & 0x7fff : body[offset + index]! & 0x7f)
      }
      found.push(indices)
    }
    offset += count * indexBytes
  }
  return found
}
