import { describe, expect, it, vi } from 'vitest'
import {
  ascii,
  baselineJpeg,
  colrBox,
  concatBytes,
  exifResolutionSegment,
  fullBox,
  hdlrBox,
  heifFtyp,
  heifStill,
  hvcCBox,
  ipcoBox,
  ipmaBox,
  iprpBox,
  irotBox,
  isoBox,
  ispeBox,
  jpegFile,
  jpegFrame,
  jpegScan,
  jpegSegment,
  mdatBox,
  metaBox,
  paddingSegment,
  pitmBox,
  pngFile,
  riffChunk,
  u32be,
  u32le,
  vp8lPayload,
  vp8Payload,
  vp8xPayload,
  WEBP_ANIMATION_FLAG,
  webpFile,
} from '../test/imageHeaders.ts'
import {
  DECODE_SIZE_READ_LIMITS,
  readDecodeSizeFrom,
  readImageDecodeSize,
  toAnalysisDecodePixels,
  type ByteRangeSource,
} from './imageDecodeSize.ts'

// 읽은 구간을 기록하는 원본. 판독이 읽기 횟수·누적 바이트·탐색 범위 제한을 지키는지 이 기록으로 확인한다.
function recordingSource(bytes: Uint8Array) {
  const reads: { start: number; end: number }[] = []
  const source: ByteRangeSource = {
    size: bytes.length,
    read: async (start, end) => {
      reads.push({ start, end })
      return bytes.slice(start, end)
    },
  }
  return { source, reads }
}

const sizeOf = (bytes: Uint8Array) => readDecodeSizeFrom(recordingSource(bytes).source)

function expectWithinReadLimits(reads: readonly { start: number; end: number }[]) {
  expect(reads.length).toBeLessThanOrEqual(DECODE_SIZE_READ_LIMITS.maxReads)
  expect(reads.reduce((total, { start, end }) => total + end - start, 0)).toBeLessThanOrEqual(DECODE_SIZE_READ_LIMITS.maxTotalReadBytes)
  for (const { start, end } of reads) {
    expect(start).toBeGreaterThanOrEqual(0)
    expect(end).toBeGreaterThan(start)
    expect(end).toBeLessThanOrEqual(DECODE_SIZE_READ_LIMITS.scanBytes)
  }
}

describe('readDecodeSizeFrom: JPEG', () => {
  it('reads the frame size after the usual segments', async () => {
    await expect(sizeOf(baselineJpeg(6000, 4000))).resolves.toEqual({ width: 6000, height: 4000 })
  })

  it.each([
    ['extended sequential (SOF1)', 0xc1],
    ['progressive (SOF2)', 0xc2],
    ['lossless (SOF3)', 0xc3],
    ['arithmetic sequential (SOF9)', 0xc9],
    ['arithmetic progressive (SOF10)', 0xca],
  ])('reads a %s frame', async (_, marker) => {
    await expect(sizeOf(baselineJpeg(4032, 3024, [], jpegFrame(4032, 3024, { marker })))).resolves.toEqual({ width: 4032, height: 3024 })
  })

  // 브라우저는 EXIF 해상도로 표시 크기(naturalWidth)를 줄이기도 하지만, 디코딩은 프레임 크기 그대로 한다.
  it('ignores the EXIF resolution and pixel dimensions and uses the frame size', async () => {
    const exif = exifResolutionSegment({ dpi: 144, pixelWidth: 3000, pixelHeight: 2000 })
    await expect(sizeOf(baselineJpeg(6000, 4000, [exif]))).resolves.toEqual({ width: 6000, height: 4000 })
  })

  it('skips an embedded thumbnail with its own frame header inside an APP segment', async () => {
    const thumbnail = jpegFile(jpegFrame(160, 120), jpegScan())
    const app1 = jpegSegment(0xe1, concatBytes(ascii('Exif'), [0, 0], thumbnail))
    await expect(sizeOf(baselineJpeg(5168, 3448, [app1]))).resolves.toEqual({ width: 5168, height: 3448 })
  })

  it('accepts fill bytes before a marker', async () => {
    const bytes = concatBytes([0xff, 0xd8, 0xff, 0xff, 0xff], jpegFrame(800, 600), [0xff], jpegScan(), [0xff, 0xd9])
    await expect(sizeOf(bytes)).resolves.toEqual({ width: 800, height: 600 })
  })

  it.each([
    ['height 0 (size given later by DNL)', jpegFrame(6000, 0)],
    ['width 0', jpegFrame(0, 4000)],
    ['no components', jpegFrame(6000, 4000, { components: 0 })],
    ['a length that does not match the components', jpegFrame(6000, 4000, { length: 14 })],
    ['a length shorter than the frame header', jpegFrame(6000, 4000, { length: 6 })],
  ])('does not guess a frame header with %s', async (_, frame) => {
    await expect(sizeOf(baselineJpeg(6000, 4000, [], frame))).resolves.toBeNull()
  })

  it.each([
    ['differential sequential (SOF5)', 0xc5],
    ['differential progressive (SOF6)', 0xc6],
    ['differential lossless (SOF7)', 0xc7],
    ['differential arithmetic (SOF13)', 0xcd],
    ['differential arithmetic progressive (SOF14)', 0xce],
    ['differential arithmetic lossless (SOF15)', 0xcf],
  ])('does not guess a hierarchical %s frame', async (_, marker) => {
    await expect(sizeOf(baselineJpeg(6000, 4000, [], jpegFrame(6000, 4000, { marker })))).resolves.toBeNull()
  })

  it('does not guess a hierarchical image that defines its size with DHP', async () => {
    const dhp = jpegSegment(0xde, [8, 0x0f, 0xa0, 0x17, 0x70, 3, 1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0])
    await expect(sizeOf(jpegFile(dhp, jpegFrame(6000, 4000), jpegScan()))).resolves.toBeNull()
  })

  it('does not guess when there are two frame headers before the scan', async () => {
    await expect(sizeOf(jpegFile(jpegFrame(160, 120), jpegFrame(6000, 4000), jpegScan()))).resolves.toBeNull()
  })

  it.each([
    ['the scan comes before any frame', jpegFile(jpegScan(), jpegFrame(6000, 4000))],
    ['the image ends before any frame', concatBytes([0xff, 0xd8, 0xff, 0xd9], jpegFrame(6000, 4000))],
    ['a second start of image', concatBytes([0xff, 0xd8, 0xff, 0xd8], jpegFrame(6000, 4000), jpegScan())],
    ['a restart marker before the frame', jpegFile([0xff, 0xd0], jpegFrame(6000, 4000), jpegScan())],
    ['an unknown marker before the frame', jpegFile(jpegSegment(0xf0, [1, 2]), jpegFrame(6000, 4000), jpegScan())],
    ['a DNL segment before the frame', jpegFile(jpegSegment(0xdc, [0x0f, 0xa0]), jpegFrame(6000, 4000), jpegScan())],
    ['a segment length below 2', jpegFile(jpegSegment(0xe1, [], 1), jpegFrame(6000, 4000), jpegScan())],
    ['bytes that are not a marker', jpegFile([0x12, 0x34], jpegFrame(6000, 4000), jpegScan())],
    ['a frame but no scan', concatBytes([0xff, 0xd8], jpegFrame(6000, 4000))],
  ])('returns null when %s', async (_, bytes) => {
    await expect(sizeOf(bytes)).resolves.toBeNull()
  })

  it('returns null for a file cut inside a segment', async () => {
    const bytes = baselineJpeg(6000, 4000)
    const frameAt = bytes.findIndex((byte, index) => byte === 0xff && bytes[index + 1] === 0xc0)
    await expect(sizeOf(bytes.subarray(0, frameAt + 6))).resolves.toBeNull()
  })

  it('stops after the read limit when large segments push the frame back, and reads no more than allowed', async () => {
    // 브라우저는 큰 APP 세그먼트를 건너뛰고 정상적으로 디코딩하지만, 판독은 제한 안에서 멈추고 크기를 모르는 사진으로 둔다.
    const segments = Array.from({ length: DECODE_SIZE_READ_LIMITS.maxReads + 1 }, () => paddingSegment(65_533))
    const { source, reads } = recordingSource(baselineJpeg(6000, 4000, segments))
    await expect(readDecodeSizeFrom(source)).resolves.toBeNull()
    expect(reads).toHaveLength(DECODE_SIZE_READ_LIMITS.maxReads)
    expectWithinReadLimits(reads)
  })

  it('still finds a frame behind a few large segments within the limits', async () => {
    const segments = Array.from({ length: 3 }, () => paddingSegment(65_533))
    const { source, reads } = recordingSource(baselineJpeg(7952, 5304, segments))
    await expect(readDecodeSizeFrom(source)).resolves.toEqual({ width: 7952, height: 5304 })
    expect(reads.length).toBeGreaterThan(1)
    expectWithinReadLimits(reads)
  })

  it('stops after the segment limit', async () => {
    const segments = Array.from({ length: DECODE_SIZE_READ_LIMITS.maxSegments }, () => jpegSegment(0xfe, [0x41]))
    await expect(sizeOf(baselineJpeg(6000, 4000, segments))).resolves.toBeNull()
    const fewer = segments.slice(0, DECODE_SIZE_READ_LIMITS.maxSegments - 8)
    await expect(sizeOf(baselineJpeg(6000, 4000, fewer))).resolves.toEqual({ width: 6000, height: 4000 })
  })

  it('stops when fill bytes run past the limit', async () => {
    const fill = new Uint8Array(DECODE_SIZE_READ_LIMITS.maxFillBytes + 1).fill(0xff)
    const bytes = concatBytes([0xff, 0xd8], fill, jpegFrame(6000, 4000), jpegScan(), [0xff, 0xd9])
    await expect(sizeOf(bytes)).resolves.toBeNull()
  })

  // 스캔 머리(SOS)는 길이 · 성분 수 Ns(1~4) · 성분마다 2바이트 · 스펙트럼·근사 3바이트로, 길이는 6 + 2·Ns다(T.81 B.2.3).
  describe('scan header', () => {
    const beforeScan = concatBytes([0xff, 0xd8], jpegFrame(6000, 4000))
    const scanHeader = (components: number, length = 6 + 2 * components) => {
      const payload = [components]
      for (let index = 0; index < components; index += 1) payload.push(index + 1, 0)
      payload.push(0, 0x3f, 0)
      return jpegSegment(0xda, payload, length)
    }

    it.each([
      ['only the scan marker remains', concatBytes(beforeScan, [0xff, 0xda])],
      ['one byte of the scan length remains', concatBytes(beforeScan, [0xff, 0xda, 0x00])],
      ['the scan header is cut', concatBytes(beforeScan, scanHeader(1).subarray(0, 7))],
      ['the scan header is cut before its last byte', concatBytes(beforeScan, scanHeader(3).subarray(0, 13))],
      ['the scan length is below the smallest header', concatBytes(beforeScan, jpegSegment(0xda, [], 2))],
      ['the scan length does not match its components', concatBytes(beforeScan, scanHeader(1, 10), [0, 0], [0x12, 0x34])],
      ['the scan has no components', concatBytes(beforeScan, scanHeader(0), [0x12, 0x34])],
      ['the scan has more than four components', concatBytes(beforeScan, scanHeader(5), [0x12, 0x34])],
    ])('returns null when %s', async (_, bytes) => {
      await expect(sizeOf(bytes)).resolves.toBeNull()
    })

    it.each([
      ['one component', 1],
      ['three components', 3],
      ['four components', 4],
    ])('accepts a complete scan header with %s', async (_, components) => {
      const bytes = concatBytes(beforeScan, scanHeader(components), [0x12, 0x34, 0xff, 0xd9])
      await expect(sizeOf(bytes)).resolves.toEqual({ width: 6000, height: 4000 })
    })

    // 판독은 파일 전체의 무결성을 보지 않는다. 스캔 머리까지만 확인하고 압축 데이터와 EOI는 읽지 않는다.
    it('accepts a complete scan header that ends the file', async () => {
      await expect(sizeOf(concatBytes(beforeScan, scanHeader(3)))).resolves.toEqual({ width: 6000, height: 4000 })
    })

    it('reads a scan header that crosses the end of the first read, within the limits', async () => {
      const first = DECODE_SIZE_READ_LIMITS.firstReadBytes
      const head = concatBytes([0xff, 0xd8], jpegFrame(6000, 4000))
      // 스캔 표식이 첫 읽기의 마지막 4바이트에 오도록 앞을 채운다(채움 세그먼트 4바이트 + 내용).
      const filler = jpegSegment(0xfe, new Uint8Array(first - head.length - 4 - 4))
      const bytes = concatBytes(head, filler, scanHeader(3), new Uint8Array(100))
      expect(bytes[first - 4]).toBe(0xff)
      expect(bytes[first - 3]).toBe(0xda)
      const { source, reads } = recordingSource(bytes)
      await expect(readDecodeSizeFrom(source)).resolves.toEqual({ width: 6000, height: 4000 })
      expect(reads).toHaveLength(2)
      expectWithinReadLimits(reads)
    })
  })
})

describe('readDecodeSizeFrom: PNG', () => {
  it.each([
    ['RGB 8-bit', { colorType: 2, bitDepth: 8 }],
    ['RGBA 16-bit', { colorType: 6, bitDepth: 16 }],
    ['palette 4-bit', { colorType: 3, bitDepth: 4 }],
    ['grayscale 1-bit, interlaced', { colorType: 0, bitDepth: 1, interlace: 1 }],
  ])('reads the IHDR size of %s', async (_, options) => {
    await expect(sizeOf(pngFile(3000, 2000, options))).resolves.toEqual({ width: 3000, height: 2000 })
  })

  it('reads the largest size PNG allows', async () => {
    await expect(sizeOf(pngFile(0x7fffffff, 1))).resolves.toEqual({ width: 0x7fffffff, height: 1 })
  })

  it.each([
    ['width 0', pngFile(0, 2000)],
    ['height 0', pngFile(3000, 0)],
    ['a width over 2^31 - 1', pngFile(0x80000000, 2000)],
    ['an invalid bit depth for the color type', pngFile(3000, 2000, { colorType: 2, bitDepth: 4 })],
    ['an unknown color type', pngFile(3000, 2000, { colorType: 5 })],
    ['an unknown compression method', pngFile(3000, 2000, { compression: 1 })],
    ['an unknown filter method', pngFile(3000, 2000, { filter: 1 })],
    ['an unknown interlace method', pngFile(3000, 2000, { interlace: 2 })],
    ['an IHDR length other than 13', pngFile(3000, 2000, { length: 14 })],
    ['a first chunk that is not IHDR', pngFile(3000, 2000, { type: 'tEXt' })],
    ['a wrong IHDR checksum', pngFile(3000, 2000, { crc: 0x12345678 })],
    ['a file cut inside IHDR', pngFile(3000, 2000).subarray(0, 28)],
  ])('returns null for %s', async (_, bytes) => {
    await expect(sizeOf(bytes)).resolves.toBeNull()
  })
})

describe('readDecodeSizeFrom: WebP', () => {
  it('reads a simple lossy (VP8) image', async () => {
    await expect(sizeOf(webpFile(riffChunk('VP8 ', vp8Payload(4000, 3000))))).resolves.toEqual({ width: 4000, height: 3000 })
  })

  it('reads a simple lossless (VP8L) image', async () => {
    await expect(sizeOf(webpFile(riffChunk('VP8L', vp8lPayload(16383, 2))))).resolves.toEqual({ width: 16383, height: 2 })
  })

  it('reads an extended (VP8X) image after its color profile, alpha and metadata chunks', async () => {
    const bytes = webpFile(
      riffChunk('VP8X', vp8xPayload(4000, 3000, 0x30)),
      riffChunk('ICCP', new Uint8Array(457)),
      riffChunk('ALPH', new Uint8Array(100)),
      riffChunk('VP8 ', vp8Payload(4000, 3000)),
      riffChunk('EXIF', new Uint8Array(51)),
    )
    await expect(sizeOf(bytes)).resolves.toEqual({ width: 4000, height: 3000 })
  })

  it('finds the image chunk behind a large alpha chunk within the limits', async () => {
    const bytes = webpFile(
      riffChunk('VP8X', vp8xPayload(4000, 3000, 0x10)),
      riffChunk('ALPH', new Uint8Array(300_000)),
      riffChunk('VP8L', vp8lPayload(4000, 3000)),
    )
    const { source, reads } = recordingSource(bytes)
    await expect(readDecodeSizeFrom(source)).resolves.toEqual({ width: 4000, height: 3000 })
    expectWithinReadLimits(reads)
  })

  it.each([
    ['a canvas that differs from the image', webpFile(riffChunk('VP8X', vp8xPayload(4000, 3000)), riffChunk('VP8 ', vp8Payload(2000, 1500)))],
    ['an animation flag', webpFile(riffChunk('VP8X', vp8xPayload(400, 300, WEBP_ANIMATION_FLAG)), riffChunk('VP8 ', vp8Payload(400, 300)))],
    [
      'animation chunks',
      webpFile(riffChunk('VP8X', vp8xPayload(400, 300)), riffChunk('ANIM', new Uint8Array(6)), riffChunk('ANMF', new Uint8Array(40))),
    ],
    ['a VP8X chunk of the wrong size', webpFile(riffChunk('VP8X', concatBytes(vp8xPayload(400, 300), [0, 0])), riffChunk('VP8 ', vp8Payload(400, 300)))],
    ['an extended image without an image chunk', webpFile(riffChunk('VP8X', vp8xPayload(400, 300)), riffChunk('EXIF', new Uint8Array(8)))],
    ['a VP8 frame that is not a key frame', webpFile(riffChunk('VP8 ', vp8Payload(400, 300, { keyFrame: false })))],
    ['a VP8 frame that is not shown', webpFile(riffChunk('VP8 ', vp8Payload(400, 300, { show: false })))],
    ['an unknown VP8 profile', webpFile(riffChunk('VP8 ', vp8Payload(400, 300, { profile: 4 })))],
    ['a wrong VP8 start code', webpFile(riffChunk('VP8 ', vp8Payload(400, 300, { startCode: [0x9d, 0x01, 0x2b] })))],
    ['a VP8 partition longer than the chunk', webpFile(riffChunk('VP8 ', vp8Payload(400, 300, { partitionLength: 1000 })))],
    ['a VP8 size of 0', webpFile(riffChunk('VP8 ', vp8Payload(0, 300)))],
    ['a wrong VP8L signature', webpFile(riffChunk('VP8L', vp8lPayload(400, 300, { signature: 0x2e })))],
    ['an unknown VP8L version', webpFile(riffChunk('VP8L', vp8lPayload(400, 300, { version: 1 })))],
    ['an unknown first chunk', webpFile(riffChunk('XMP ', new Uint8Array(10)), riffChunk('VP8 ', vp8Payload(400, 300)))],
  ])('returns null for %s', async (_, bytes) => {
    await expect(sizeOf(bytes)).resolves.toBeNull()
  })

  it('returns null when the RIFF size runs past the end of the file', async () => {
    const bytes = webpFile(riffChunk('VP8 ', vp8Payload(400, 300)))
    await expect(sizeOf(bytes.subarray(0, bytes.length - 2))).resolves.toBeNull()
  })

  it('returns null when a chunk runs past the RIFF size', async () => {
    await expect(sizeOf(webpFile(riffChunk('VP8 ', vp8Payload(400, 300), 4000)))).resolves.toBeNull()
  })

  // 홀수 길이 청크 뒤에는 채움 1바이트가 RIFF 범위 안에 있어야 한다(RIFF 컨테이너 명세).
  describe('odd chunk padding', () => {
    const unpadded = (type: string, payload: Uint8Array) => concatBytes(ascii(type), u32le(payload.length), payload)
    const oddVp8 = () => concatBytes(vp8Payload(400, 300), [0])

    it('builds odd-length image chunks for these cases', () => {
      expect(vp8lPayload(400, 300).length % 2).toBe(1)
      expect(oddVp8().length % 2).toBe(1)
    })

    it.each([
      ['a lossless (VP8L) chunk', () => webpFile(unpadded('VP8L', vp8lPayload(400, 300)))],
      ['a lossy (VP8) chunk', () => webpFile(unpadded('VP8 ', oddVp8()))],
      ['an extended image chunk', () => webpFile(riffChunk('VP8X', vp8xPayload(400, 300)), unpadded('VP8L', vp8lPayload(400, 300)))],
    ])('returns null when the padding byte of %s lies outside the RIFF size', async (_, build) => {
      await expect(sizeOf(build())).resolves.toBeNull()
    })

    it('returns null when the padding byte is outside a RIFF size that is shorter than the file', async () => {
      const chunk = unpadded('VP8L', vp8lPayload(400, 300))
      const body = concatBytes(ascii('WEBP'), chunk)
      const bytes = concatBytes(ascii('RIFF'), u32le(body.length), body, [0])
      await expect(sizeOf(bytes)).resolves.toBeNull()
    })

    it.each([
      ['a lossless (VP8L) chunk', () => webpFile(riffChunk('VP8L', vp8lPayload(400, 300)))],
      ['a lossy (VP8) chunk', () => webpFile(riffChunk('VP8 ', oddVp8()))],
      ['an even-length lossy chunk without padding', () => webpFile(riffChunk('VP8 ', vp8Payload(400, 300)))],
      [
        'an image after odd-length metadata chunks',
        () => webpFile(riffChunk('VP8X', vp8xPayload(400, 300)), riffChunk('ICCP', new Uint8Array(457)), riffChunk('VP8L', vp8lPayload(400, 300))),
      ],
    ])('reads %s with its padding inside the RIFF size', async (_, build) => {
      await expect(sizeOf(build())).resolves.toEqual({ width: 400, height: 300 })
    })
  })
})

describe('readDecodeSizeFrom: HEIF', () => {
  it('reads the size (ispe) of the primary item', async () => {
    await expect(sizeOf(heifStill(4032, 3024))).resolves.toEqual({ width: 4032, height: 3024 })
  })

  // 아이폰 HEIC의 대표 이미지는 512×512 타일을 이어 붙인 grid다. 디코딩 결과는 grid 자신의 ispe 크기다.
  it('uses the size of a grid primary item, not the size of its tiles', async () => {
    const bytes = concatBytes(
      heifFtyp(),
      metaBox(
        hdlrBox(),
        pitmBox(49),
        iprpBox(
          ipcoBox(hvcCBox(), ispeBox(512, 512), ispeBox(4032, 3024), irotBox(3), colrBox()),
          ipmaBox([
            ...Array.from({ length: 48 }, (_, index) => ({ itemId: index + 1, properties: [1, 2] })),
            { itemId: 49, properties: [3, 4, 5] },
          ]),
        ),
      ),
      mdatBox(),
    )
    await expect(sizeOf(bytes)).resolves.toEqual({ width: 4032, height: 3024 })
  })

  it('reads 32-bit item ids and 16-bit property indices', async () => {
    const bytes = concatBytes(
      heifFtyp(),
      metaBox(
        hdlrBox(),
        pitmBox(70_000, 1),
        iprpBox(ipcoBox(hvcCBox(), ispeBox(5712, 4284)), ipmaBox([{ itemId: 70_000, properties: [1, 2] }], { version: 1, flags: 1 })),
      ),
    )
    await expect(sizeOf(bytes)).resolves.toEqual({ width: 5712, height: 4284 })
  })

  it('ignores property index 0, which means no property', async () => {
    const bytes = concatBytes(heifFtyp(), metaBox(hdlrBox(), pitmBox(1), iprpBox(ipcoBox(ispeBox(800, 600)), ipmaBox([{ itemId: 1, properties: [0, 1] }]))))
    await expect(sizeOf(bytes)).resolves.toEqual({ width: 800, height: 600 })
  })

  it('reads the primary item listed in a second association box', async () => {
    const bytes = concatBytes(
      heifFtyp(),
      metaBox(
        hdlrBox(),
        pitmBox(2),
        iprpBox(ipcoBox(ispeBox(512, 512), ispeBox(4000, 3000)), ipmaBox([{ itemId: 1, properties: [1] }]), ipmaBox([{ itemId: 2, properties: [2] }], { version: 1 })),
      ),
    )
    await expect(sizeOf(bytes)).resolves.toEqual({ width: 4000, height: 3000 })
  })

  it('finds the metadata behind a media data box within the scan range', async () => {
    const bytes = concatBytes(heifFtyp(), mdatBox(1_000_000), metaBox(hdlrBox(), pitmBox(1), iprpBox(ipcoBox(ispeBox(4032, 3024)), ipmaBox([{ itemId: 1, properties: [1] }]))))
    const { source, reads } = recordingSource(bytes)
    await expect(readDecodeSizeFrom(source)).resolves.toEqual({ width: 4032, height: 3024 })
    expectWithinReadLimits(reads)
  })

  it('reads a media data box with a 64-bit size before the metadata', async () => {
    const mdat = concatBytes(u32be(1), ascii('mdat'), u32be(0), u32be(16 + 8), new Uint8Array(8))
    const bytes = concatBytes(heifFtyp(), mdat, metaBox(hdlrBox(), pitmBox(1), iprpBox(ipcoBox(ispeBox(640, 480)), ipmaBox([{ itemId: 1, properties: [1] }]))))
    await expect(sizeOf(bytes)).resolves.toEqual({ width: 640, height: 480 })
  })

  it('does not read metadata that starts after the scan range', async () => {
    const bytes = concatBytes(
      heifFtyp(),
      mdatBox(DECODE_SIZE_READ_LIMITS.scanBytes),
      metaBox(hdlrBox(), pitmBox(1), iprpBox(ipcoBox(ispeBox(4032, 3024)), ipmaBox([{ itemId: 1, properties: [1] }]))),
    )
    const { source, reads } = recordingSource(bytes)
    await expect(readDecodeSizeFrom(source)).resolves.toBeNull()
    expectWithinReadLimits(reads)
  })

  it('does not read a metadata box larger than its limit', async () => {
    const filler = isoBox('free', new Uint8Array(DECODE_SIZE_READ_LIMITS.maxHeifMetaBytes))
    const bytes = concatBytes(heifFtyp(), metaBox(hdlrBox(), pitmBox(1), filler, iprpBox(ipcoBox(ispeBox(4032, 3024)), ipmaBox([{ itemId: 1, properties: [1] }]))))
    const { source, reads } = recordingSource(bytes)
    await expect(readDecodeSizeFrom(source)).resolves.toBeNull()
    expectWithinReadLimits(reads)
  })

  const properties = (...boxes: Uint8Array[]) => ipcoBox(...boxes)
  const primaryWith = (...indices: number[]) => ipmaBox([{ itemId: 1, properties: indices }])
  const heif = (...metaChildren: Uint8Array[]) => concatBytes(heifFtyp(), metaBox(...metaChildren), mdatBox())

  it.each([
    ['no primary item', heif(hdlrBox(), iprpBox(properties(ispeBox(800, 600)), primaryWith(1)))],
    ['two primary item boxes', heif(hdlrBox(), pitmBox(1), pitmBox(1), iprpBox(properties(ispeBox(800, 600)), primaryWith(1)))],
    // grid 대표 이미지에 크기가 없으면 타일 크기로 추측하지 않는다.
    [
      'a primary item without its own size',
      heif(hdlrBox(), pitmBox(2), iprpBox(properties(ispeBox(512, 512), colrBox()), ipmaBox([{ itemId: 1, properties: [1] }, { itemId: 2, properties: [2] }]))),
    ],
    ['a primary item with two sizes', heif(hdlrBox(), pitmBox(1), iprpBox(properties(ispeBox(512, 512), ispeBox(4032, 3024)), primaryWith(1, 2)))],
    [
      'a primary item listed twice',
      heif(hdlrBox(), pitmBox(1), iprpBox(properties(ispeBox(512, 512), ispeBox(4032, 3024)), primaryWith(1), primaryWith(2))),
    ],
    ['a property index past the property list', heif(hdlrBox(), pitmBox(1), iprpBox(properties(ispeBox(800, 600)), primaryWith(1, 3)))],
    ['a primary item without associations', heif(hdlrBox(), pitmBox(1), iprpBox(properties(ispeBox(800, 600)), ipmaBox([{ itemId: 2, properties: [1] }])))],
    ['no association box', heif(hdlrBox(), pitmBox(1), iprpBox(properties(ispeBox(800, 600))))],
    ['no property container', heif(hdlrBox(), pitmBox(1), iprpBox(primaryWith(1)))],
    ['two property containers', heif(hdlrBox(), pitmBox(1), iprpBox(properties(ispeBox(800, 600)), properties(ispeBox(800, 600)), primaryWith(1)))],
    ['a size of 0', heif(hdlrBox(), pitmBox(1), iprpBox(properties(ispeBox(0, 600)), primaryWith(1)))],
    ['a size property that is too short', heif(hdlrBox(), pitmBox(1), iprpBox(properties(fullBox('ispe', 0, 0, u32be(800))), primaryWith(1)))],
    ['an unknown size property version', heif(hdlrBox(), pitmBox(1), iprpBox(properties(fullBox('ispe', 1, 0, u32be(800), u32be(600))), primaryWith(1)))],
    ['a handler that is not a picture', heif(hdlrBox('vide'), pitmBox(1), iprpBox(properties(ispeBox(800, 600)), primaryWith(1)))],
    ['no handler', heif(pitmBox(1), iprpBox(properties(ispeBox(800, 600)), primaryWith(1)))],
    ['more association entries than bytes', heif(hdlrBox(), pitmBox(1), iprpBox(properties(ispeBox(800, 600)), ipmaBox([{ itemId: 1, properties: [1] }], { entryCount: 1000 })))],
    ['an unknown association version', heif(hdlrBox(), pitmBox(1), iprpBox(properties(ispeBox(800, 600)), ipmaBox([{ itemId: 1, properties: [1] }], { version: 2 })))],
  ])('returns null for %s', async (_, bytes) => {
    await expect(sizeOf(bytes)).resolves.toBeNull()
  })

  it.each([
    ['a metadata box version other than 0', concatBytes(heifFtyp(), fullBox('meta', 1, 0, hdlrBox(), pitmBox(1)))],
    ['a child box larger than its parent', concatBytes(heifFtyp(), metaBox(hdlrBox(), concatBytes(u32be(400), ascii('pitm'), [0, 0, 0, 0, 0, 1])))],
    ['a child box with size 0', concatBytes(heifFtyp(), metaBox(hdlrBox(), concatBytes(u32be(0), ascii('pitm'), [0, 0, 0, 0, 0, 1])))],
    ['a child box smaller than its header', concatBytes(heifFtyp(), metaBox(hdlrBox(), concatBytes(u32be(4), ascii('pitm'))))],
    ['a top-level box past the end of the file', concatBytes(heifFtyp(), u32be(1000), ascii('meta'), [0, 0, 0, 0])],
    ['a 64-bit box size beyond safe integers', concatBytes(heifFtyp(), u32be(1), ascii('mdat'), u32be(0x00200000), u32be(0), new Uint8Array(8))],
    ['no metadata box', concatBytes(heifFtyp(), isoBox('moov', new Uint8Array(16)), mdatBox())],
  ])('returns null for %s', async (_, bytes) => {
    await expect(sizeOf(bytes)).resolves.toBeNull()
  })
})

describe('readDecodeSizeFrom: limits and unknown content', () => {
  it('reads only the first 64 KB when the structure is found there', async () => {
    const bytes = concatBytes(baselineJpeg(6000, 4000), new Uint8Array(500_000))
    const { source, reads } = recordingSource(bytes)
    await expect(readDecodeSizeFrom(source)).resolves.toEqual({ width: 6000, height: 4000 })
    expect(reads).toEqual([{ start: 0, end: DECODE_SIZE_READ_LIMITS.firstReadBytes }])
  })

  it('reads a small file once', async () => {
    const bytes = pngFile(120, 160)
    const { source, reads } = recordingSource(bytes)
    await expect(readDecodeSizeFrom(source)).resolves.toEqual({ width: 120, height: 160 })
    expect(reads).toEqual([{ start: 0, end: bytes.length }])
  })

  it.each([
    ['an empty file', new Uint8Array(0)],
    ['text', new Uint8Array(ascii('not an image at all'))],
    ['GIF', new Uint8Array([...ascii('GIF89a'), 1, 0, 1, 0, 0, 0, 0])],
    ['AVIF', concatBytes(isoBox('ftyp', ascii('avif'), [0, 0, 0, 0], ascii('mif1'), ascii('avif')), metaBox(hdlrBox(), pitmBox(1)))],
  ])('returns null for %s', async (_, bytes) => {
    await expect(sizeOf(bytes)).resolves.toBeNull()
  })

  // 확장자나 MIME이 아니라 내용으로 형식을 정한다.
  it('uses the content rather than the name or reported type', async () => {
    const pngNamedJpeg = new File([pngFile(300, 200)], 'photo.jpg', { type: 'image/jpeg' })
    const jpegNamedHeic = new File([baselineJpeg(640, 480)], 'IMG_0001.HEIC', { type: 'image/heic' })
    await expect(readImageDecodeSize(pngNamedJpeg)).resolves.toEqual({ width: 300, height: 200 })
    await expect(readImageDecodeSize(jpegNamedHeic)).resolves.toEqual({ width: 640, height: 480 })
  })

  it('returns null instead of throwing when the file cannot be read', async () => {
    const gone = new File([baselineJpeg(640, 480)], 'gone.jpg', { type: 'image/jpeg' })
    vi.spyOn(gone, 'slice').mockImplementation(() => {
      throw new DOMException('File was removed', 'NotReadableError')
    })
    await expect(readImageDecodeSize(gone)).resolves.toBeNull()

    const failing: ByteRangeSource = { size: 100, read: () => Promise.reject(new Error('read failed')) }
    await expect(readDecodeSizeFrom(failing)).resolves.toBeNull()
    const short: ByteRangeSource = { size: 100, read: async () => new Uint8Array(10) }
    await expect(readDecodeSizeFrom(short)).resolves.toBeNull()
  })
})

describe('toAnalysisDecodePixels', () => {
  it('uses the larger of the structure size and the display size', () => {
    // 표시 크기가 EXIF 해상도로 줄어든 경우
    expect(toAnalysisDecodePixels({ width: 6000, height: 4000 }, 3000, 2000)).toBe(24_000_000)
    // 판독한 크기가 표시 크기보다 작게 나온 경우에도 표시 크기보다 작게 정하지 않는다.
    expect(toAnalysisDecodePixels({ width: 3000, height: 2000 }, 6000, 4000)).toBe(24_000_000)
    expect(toAnalysisDecodePixels({ width: 4032, height: 3024 }, 3024, 4032)).toBe(4032 * 3024)
  })

  it('leaves the cost unknown when the structure size is missing or does not fit a safe integer', () => {
    expect(toAnalysisDecodePixels(null, 6000, 4000)).toBeNull()
    expect(toAnalysisDecodePixels({ width: 0xffffffff, height: 0xffffffff }, 6000, 4000)).toBeNull()
    expect(toAnalysisDecodePixels({ width: 0, height: 4000 }, 6000, 4000)).toBeNull()
  })

  it('uses the structure size when the display size is not usable', () => {
    expect(toAnalysisDecodePixels({ width: 6000, height: 4000 }, 0, 0)).toBe(24_000_000)
  })
})
