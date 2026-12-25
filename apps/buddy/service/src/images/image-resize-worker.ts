import type { ImageJob, ResizedImage } from './imageResize'
import { Buffer } from 'node:buffer'
import { parentPort } from 'node:worker_threads'
import { fliph, flipv, PhotonImage, resize, SamplingFilter } from '@silvia-odwyer/photon-node'

// Read the orientation tag from the JPEG APP1 directory without following
// arbitrary EXIF offsets outside this segment.
function orientation(bytes: Uint8Array) {
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (bytes.length < 4 || data.getUint16(0) !== 0xFFD8)
    return 1
  for (let at = 2; at + 4 <= bytes.length && bytes[at] === 0xFF;) {
    const marker = bytes[at + 1]
    const size = data.getUint16(at + 2)
    const end = at + 2 + size
    if (marker === 0xDA || size < 2 || end > bytes.length)
      break
    if (marker === 0xE1 && size >= 16 && data.getUint32(at + 4) === 0x45786966 && data.getUint16(at + 8) === 0) {
      const tiff = at + 10
      const little = data.getUint16(tiff) === 0x4949
      if ((!little && data.getUint16(tiff) !== 0x4D4D) || data.getUint16(tiff + 2, little) !== 42)
        break
      const directory = tiff + data.getUint32(tiff + 4, little)
      if (directory + 2 > end)
        break
      const count = data.getUint16(directory, little)
      for (let i = 0, pos = directory + 2; i < count && pos + 12 <= end; i++, pos += 12) {
        if (data.getUint16(pos, little) === 0x0112 && data.getUint16(pos + 2, little) === 3 && data.getUint32(pos + 4, little) === 1) {
          const value = data.getUint16(pos + 8, little)
          return value >= 1 && value <= 8 ? value : 1
        }
      }
    }
    at = end
  }
  return 1
}

// Quarter turns are exact pixel permutations. Interpolating around the
// image centre would introduce transparent edges on small or odd images.
function transpose(image: PhotonImage, code: number) {
  const width = image.get_width()
  const height = image.get_height()
  const bytes = image.get_raw_pixels()
  const src = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4)
  const dest = new Uint32Array(src.length)
  const reverseX = code === 6 || code === 7
  const reverseY = code === 7 || code === 8
  for (let row = 0; row < height; row++) {
    const x = reverseX ? height - row - 1 : row
    for (let col = 0; col < width; col++) {
      const y = reverseY ? width - col - 1 : col
      dest[y * height + x] = src[row * width + col]!
    }
  }
  return new PhotonImage(new Uint8Array(dest.buffer), height, width)
}

function encode({ inputBytes, mimeType, options, png }: ImageJob): ResizedImage | null {
  let image = PhotonImage.new_from_byteslice(inputBytes)
  try {
    const code = orientation(inputBytes)
    if (code === 2 || code === 3)
      fliph(image)
    if (code === 4 || code === 3)
      flipv(image)
    if (code >= 5) {
      const rotated = transpose(image, code)
      image.free()
      image = rotated
    }
    const originalWidth = image.get_width()
    const originalHeight = image.get_height()
    const dimensions = { originalWidth, originalHeight }
    const full = { ...dimensions, width: originalWidth, height: originalHeight, wasResized: false }
    const base64 = (bytes: Uint8Array) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
    if (png)
      return { ...full, data: base64(image.get_bytes()), mimeType: 'image/png' }
    const { maxBytes = 4.5 * 1024 * 1024, maxWidth = 2000, maxHeight = 2000, jpegQuality = 80 } = options ?? {}
    if (!(maxWidth > 0 && maxHeight > 0 && maxBytes > 0))
      return null
    const scale = Math.min(1, maxWidth / originalWidth, maxHeight / originalHeight)
    if (scale === 1 && code === 1 && Math.ceil(inputBytes.length / 3) * 4 <= maxBytes)
      return { ...full, data: base64(inputBytes), mimeType }
    let width = Math.max(1, Math.round(originalWidth * scale))
    let height = Math.max(1, Math.round(originalHeight * scale))
    for (;;) {
      const fitted = width === originalWidth && height === originalHeight
        ? image
        : resize(image, width, height, SamplingFilter.Lanczos3)
      try {
        const result = { ...dimensions, width, height, wasResized: width !== originalWidth || height !== originalHeight }
        const fits = (bytes: Uint8Array) => Math.ceil(bytes.byteLength / 3) * 4 <= maxBytes
        const lossless = fitted.get_bytes()
        if (fits(lossless))
          return { ...result, data: base64(lossless), mimeType: 'image/png' }
        for (const quality of [jpegQuality, 65, 45, 25]) {
          const bytes = fitted.get_bytes_jpeg(Math.min(quality, jpegQuality))
          if (fits(bytes))
            return { ...result, data: base64(bytes), mimeType: 'image/jpeg' }
        }
        if (width === 1 && height === 1)
          return null
        width = Math.max(1, Math.floor(width * 0.75))
        height = Math.max(1, Math.floor(height * 0.75))
      }
      finally {
        if (fitted !== image)
          fitted.free()
      }
    }
  }
  finally {
    image.free()
  }
}

parentPort?.once('message', (job: ImageJob) => {
  let result: ResizedImage | null = null
  try {
    result = encode(job)
  }
  catch {
    // Corrupt or unsupported data is never returned as a successful image.
  }
  parentPort?.postMessage({ type: 'lexora:image-resize', result })
})
