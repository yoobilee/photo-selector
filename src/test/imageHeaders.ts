// 디코딩 비용 판독 테스트용 이미지 구조. 형식별 머리 구조를 바이트로 직접 만든다.
// 화소 데이터는 넣지 않으므로 브라우저 디코딩은 하지 못한다(실제 디코딩은 E2E에서 브라우저가 만든 JPEG로 확인한다).
export type Bytes = readonly number[] | Uint8Array
// Blob·File에 그대로 넣을 수 있는 바이트 배열
export type ByteArray = Uint8Array<ArrayBuffer>

export function concatBytes(...parts: Bytes[]): ByteArray {
  const result = new Uint8Array(parts.reduce((total, part) => total + part.length, 0))
  let offset = 0
  for (const part of parts) {
    result.set(part, offset)
    offset += part.length
  }
  return result
}

export const ascii = (value: string): number[] => [...value].map((character) => character.charCodeAt(0))
export const u16be = (value: number): number[] => [(value >>> 8) & 0xff, value & 0xff]
export const u24be = (value: number): number[] => [(value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]
export const u32be = (value: number): number[] => [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]
export const u16le = (value: number): number[] => [value & 0xff, (value >>> 8) & 0xff]
export const u24le = (value: number): number[] => [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff]
export const u32le = (value: number): number[] => [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff]

// ---------- JPEG ----------

// 표식(0xFF, 코드) · 길이(자기 자신 2바이트 포함) · 내용. 길이를 직접 주면 잘못된 세그먼트도 만들 수 있다.
export function jpegSegment(marker: number, payload: Bytes, length = payload.length + 2): ByteArray {
  return concatBytes([0xff, marker], u16be(length), payload)
}

export interface JpegFrameOptions {
  readonly marker?: number
  readonly components?: number
  readonly length?: number
}

// 프레임 헤더(SOF): 정밀도 · 높이 · 폭 · 성분 수 · 성분마다 3바이트
export function jpegFrame(width: number, height: number, { marker = 0xc0, components = 3, length }: JpegFrameOptions = {}): ByteArray {
  const payload = [8, ...u16be(height), ...u16be(width), components]
  for (let index = 0; index < components; index += 1) payload.push(index + 1, 0x11, 0)
  return jpegSegment(marker, payload, length)
}

const jfif = () => jpegSegment(0xe0, [...ascii('JFIF'), 0, 1, 1, 0, 0, 1, 0, 1, 0, 0])
const quantizationTable = () => jpegSegment(0xdb, [0, ...Array.from({ length: 64 }, () => 1)])
const huffmanTable = () => jpegSegment(0xc4, [0, ...Array.from({ length: 16 }, (_, index) => (index === 0 ? 1 : 0)), 0])

// 스캔 시작(SOS)과 짧은 압축 데이터
export const jpegScan = (): ByteArray => concatBytes(jpegSegment(0xda, [1, 1, 0, 0, 0x3f, 0]), [0x12, 0x34, 0xff, 0x00, 0x56])

// SOI · 주어진 세그먼트들 · EOI
export const jpegFile = (...segments: Bytes[]): ByteArray => concatBytes([0xff, 0xd8], ...segments, [0xff, 0xd9])

// 일반적인 JPEG 구성: APP0 · (추가 세그먼트) · DQT · SOF · DHT · SOS
export function baselineJpeg(width: number, height: number, before: Bytes[] = [], frame = jpegFrame(width, height)): ByteArray {
  return jpegFile(jfif(), ...before, quantizationTable(), frame, huffmanTable(), jpegScan())
}

export interface ExifResolution {
  readonly dpi: number
  // EXIF 화소 크기(PixelXDimension·PixelYDimension). 브라우저는 이 값이 해상도로 보정한 크기와 맞을 때만 표시 크기를 바꾼다.
  readonly pixelWidth: number
  readonly pixelHeight: number
  readonly littleEndian?: boolean
}

// EXIF 해상도 정보만 담은 APP1 세그먼트(IFD0: XResolution·YResolution·ResolutionUnit=인치·Exif IFD, Exif IFD: 화소 크기)
export function exifResolutionSegment({ dpi, pixelWidth, pixelHeight, littleEndian = true }: ExifResolution): ByteArray {
  const word = (value: number) => (littleEndian ? u16le(value) : u16be(value))
  const long = (value: number) => (littleEndian ? u32le(value) : u32be(value))
  const ifd0Offset = 8
  const ifd0Entries = 4
  const exifIfdOffset = ifd0Offset + 2 + ifd0Entries * 12 + 4
  const exifEntries = 2
  const rationalOffset = exifIfdOffset + 2 + exifEntries * 12 + 4
  const entry = (tag: number, type: number, value: number[]) => [...word(tag), ...word(type), ...long(1), ...value]
  const shortValue = (value: number) => [...word(value), 0, 0]
  const tiff = [
    ...ascii(littleEndian ? 'II' : 'MM'),
    ...word(42),
    ...long(ifd0Offset),
    ...word(ifd0Entries),
    ...entry(0x011a, 5, long(rationalOffset)),
    ...entry(0x011b, 5, long(rationalOffset + 8)),
    ...entry(0x0128, 3, shortValue(2)),
    ...entry(0x8769, 4, long(exifIfdOffset)),
    ...long(0),
    ...word(exifEntries),
    ...entry(0xa002, 4, long(pixelWidth)),
    ...entry(0xa003, 4, long(pixelHeight)),
    ...long(0),
    ...long(dpi),
    ...long(1),
    ...long(dpi),
    ...long(1),
  ]
  return jpegSegment(0xe1, [...ascii('Exif'), 0, 0, ...tiff])
}

// 브라우저가 무시하는 응용 세그먼트(APP15). 큰 세그먼트를 여러 개 넣어 프레임 헤더를 파일 뒤쪽으로 밀 때 쓴다.
export const paddingSegment = (payloadLength: number): ByteArray => jpegSegment(0xef, new Uint8Array(payloadLength))

// 브라우저가 만든 JPEG의 SOI 바로 뒤에 세그먼트를 넣는다. 화소 데이터는 그대로다.
export function insertAfterJpegStart(jpeg: ByteArray, ...segments: Bytes[]): ByteArray {
  if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8) throw new Error('not a JPEG')
  return concatBytes(jpeg.subarray(0, 2), ...segments, jpeg.subarray(2))
}

// ---------- PNG ----------

let crcTable: Uint32Array | null = null

export function crc32(bytes: Bytes): number {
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

export function pngChunk(type: string, data: Bytes, { length = data.length, crc }: { length?: number; crc?: number } = {}): ByteArray {
  const typeAndData = concatBytes(ascii(type), data)
  return concatBytes(u32be(length), typeAndData, u32be(crc ?? crc32(typeAndData)))
}

export interface PngHeaderOptions {
  readonly bitDepth?: number
  readonly colorType?: number
  readonly compression?: number
  readonly filter?: number
  readonly interlace?: number
  readonly length?: number
  readonly type?: string
  readonly crc?: number
}

export function pngFile(width: number, height: number, options: PngHeaderOptions = {}): ByteArray {
  const { bitDepth = 8, colorType = 2, compression = 0, filter = 0, interlace = 0, length, type = 'IHDR', crc } = options
  const header = [...u32be(width), ...u32be(height), bitDepth, colorType, compression, filter, interlace]
  return concatBytes(
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    pngChunk(type, header, { length, crc }),
    pngChunk('IDAT', [0x78, 0x9c, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01]),
    pngChunk('IEND', []),
  )
}

// ---------- WebP ----------

// RIFF 청크: 종류 · 크기(리틀 엔디언) · 내용 · 홀수 길이면 채움 1바이트
export function riffChunk(type: string, payload: Bytes, size = payload.length): ByteArray {
  return concatBytes(ascii(type), u32le(size), payload, payload.length % 2 ? [0] : [])
}

export function webpFile(...chunks: Bytes[]): ByteArray {
  const body = concatBytes(ascii('WEBP'), ...chunks)
  return concatBytes(ascii('RIFF'), u32le(body.length), body)
}

export interface Vp8Options {
  readonly keyFrame?: boolean
  readonly show?: boolean
  readonly profile?: number
  readonly startCode?: readonly number[]
  readonly partitionLength?: number
}

// 손실 압축(VP8) 키 프레임 머리: 프레임 태그 3바이트 · 시작 코드 · 폭 · 높이(각 14비트)
export function vp8Payload(width: number, height: number, options: Vp8Options = {}): ByteArray {
  const { keyFrame = true, show = true, profile = 0, startCode = [0x9d, 0x01, 0x2a], partitionLength = 1 } = options
  const tag = (keyFrame ? 0 : 1) | (profile << 1) | ((show ? 1 : 0) << 4) | (partitionLength << 5)
  return concatBytes(u24le(tag), startCode, u16le(width), u16le(height), new Uint8Array(10))
}

// 무손실 압축(VP8L) 머리: 서명 0x2F · 폭-1(14비트) · 높이-1(14비트) · 알파 1비트 · 버전 3비트
export function vp8lPayload(width: number, height: number, { signature = 0x2f, version = 0 } = {}): ByteArray {
  const bits = (((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14) | (version << 29)) >>> 0
  return concatBytes([signature], u32le(bits), new Uint8Array(4))
}

// 확장 형식(VP8X) 머리: 기능 표시 · 예약 3바이트 · 캔버스 폭-1 · 높이-1(각 24비트)
export const WEBP_ANIMATION_FLAG = 0x02
export const vp8xPayload = (width: number, height: number, flags = 0): ByteArray =>
  concatBytes([flags, 0, 0, 0], u24le(width - 1), u24le(height - 1))

// ---------- HEIF ----------

export const isoBox = (type: string, ...payload: Bytes[]): ByteArray => {
  const body = concatBytes(...payload)
  return concatBytes(u32be(body.length + 8), ascii(type), body)
}

// FullBox: 버전 1바이트 · 플래그 3바이트 뒤에 내용
export const fullBox = (type: string, version: number, flags: number, ...payload: Bytes[]): ByteArray =>
  isoBox(type, [version], u24be(flags), ...payload)

export const heifFtyp = (): ByteArray => isoBox('ftyp', ascii('heic'), [0, 0, 0, 0], ascii('mif1'), ascii('heic'))
export const hdlrBox = (handler = 'pict'): ByteArray =>
  fullBox('hdlr', 0, 0, [0, 0, 0, 0], ascii(handler), new Uint8Array(12), [0])
export const pitmBox = (itemId: number, version = 0): ByteArray =>
  fullBox('pitm', version, 0, version === 0 ? u16be(itemId) : u32be(itemId))
export const ispeBox = (width: number, height: number): ByteArray => fullBox('ispe', 0, 0, u32be(width), u32be(height))
export const irotBox = (quarterTurns: number): ByteArray => isoBox('irot', [quarterTurns])
export const colrBox = (): ByteArray => isoBox('colr', ascii('nclx'), [0, 1, 0, 13, 0, 6, 0])
export const hvcCBox = (): ByteArray => isoBox('hvcC', new Uint8Array(23))

export interface ItemProperties {
  readonly itemId: number
  // ipco 안 속성의 1부터 시작하는 번호. 0은 '속성 없음'이다.
  readonly properties: readonly number[]
}

export function ipmaBox(entries: readonly ItemProperties[], { version = 0, flags = 0, entryCount = entries.length } = {}): ByteArray {
  const body: number[] = [...u32be(entryCount)]
  for (const { itemId, properties } of entries) {
    body.push(...(version === 0 ? u16be(itemId) : u32be(itemId)), properties.length)
    for (const index of properties) body.push(...(flags & 1 ? u16be(index) : [index]))
  }
  return fullBox('ipma', version, flags, body)
}

export const ipcoBox = (...properties: Bytes[]): ByteArray => isoBox('ipco', ...properties)
export const iprpBox = (...children: Bytes[]): ByteArray => isoBox('iprp', ...children)
export const metaBox = (...children: Bytes[]): ByteArray => fullBox('meta', 0, 0, ...children)
export const mdatBox = (length = 4): ByteArray => isoBox('mdat', new Uint8Array(length))

// 대표 이미지 한 장(항목 1)과 그 크기(ispe)만 있는 HEIC
export function heifStill(width: number, height: number, ...extraMeta: Bytes[]): ByteArray {
  return concatBytes(
    heifFtyp(),
    metaBox(hdlrBox(), pitmBox(1), ...extraMeta, iprpBox(ipcoBox(hvcCBox(), ispeBox(width, height)), ipmaBox([{ itemId: 1, properties: [1, 2] }]))),
    mdatBox(),
  )
}
