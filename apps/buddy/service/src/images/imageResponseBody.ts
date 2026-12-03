import { Buffer } from 'node:buffer'
import process from 'node:process'
import { convertToPng } from '@earendil-works/pi-coding-agent'
import { publicWebUrl, readResponseBytes } from '../../../platform/network/publicWebTransport'
import { WebError } from '../../../shared/network/webProtocol'
import { ImageGenerationError } from './ImageGenerationGateway'
import { ImageTransformError } from './ImageTransformError'
import { runNativeImage } from './runNativeImage'

const MAX_GENERATED_IMAGE_BYTES = 32 * 1024 * 1024
const MAX_RESPONSE_BYTES = Math.ceil(MAX_GENERATED_IMAGE_BYTES * 4 / 3) + 2 * 1024 * 1024
const MAX_IMAGE_URL_LENGTH = 8192
const MAX_IMAGE_URL_REDIRECTS = 3
const PNG_SIGNATURE = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10])
const DATA_URL_BASE64_PREFIX = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,/i

export async function* readResponseChunks(response: Response, signal: AbortSignal): AsyncGenerator<string> {
  if (!response.body) {
    signal.throwIfAborted()
    return
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let receivedBytes = 0
  const cancel = () => {
    void reader.cancel().catch(() => {})
  }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    signal.throwIfAborted()
    const declaredLength = Number(response.headers.get('content-length'))
    if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BYTES)
      throw new ImageGenerationError('IMAGE_GENERATION_RESPONSE_TOO_LARGE')
    while (true) {
      signal.throwIfAborted()
      const chunk = await reader.read()
      signal.throwIfAborted()
      if (chunk.done) {
        yield decoder.decode()
        return
      }
      receivedBytes += chunk.value.byteLength
      if (receivedBytes > MAX_RESPONSE_BYTES)
        throw new ImageGenerationError('IMAGE_GENERATION_RESPONSE_TOO_LARGE')
      yield decoder.decode(chunk.value, { stream: true })
    }
  }
  finally {
    signal.removeEventListener('abort', cancel)
    cancel()
    reader.releaseLock()
  }
}

export async function readBoundedResponse(response: Response, signal: AbortSignal): Promise<string> {
  const parts: string[] = []
  for await (const chunk of readResponseChunks(response, signal))
    parts.push(chunk)
  return parts.join('')
}

export function decodePng(value: string): Uint8Array {
  if (!/^[A-Z0-9+/]*={0,2}$/i.test(value))
    throw new ImageGenerationError('IMAGE_GENERATION_INVALID_RESPONSE')
  return assertPng(new Uint8Array(Buffer.from(value, 'base64')))
}

export async function decodeGeneratedImageBase64(value: string, signal: AbortSignal): Promise<Uint8Array> {
  const normalized = value.trim().replace(DATA_URL_BASE64_PREFIX, '')
  if (!normalized || !/^[A-Z0-9+/]*={0,2}$/i.test(normalized))
    throw new ImageGenerationError('IMAGE_GENERATION_INVALID_RESPONSE')
  const bytes = Buffer.from(normalized, 'base64')
  return normalizeGeneratedImageBytes(new Uint8Array(bytes), signal)
}

export function readProviderImageItem(result: unknown): { b64_json?: string, url?: string } | undefined {
  if (!result || typeof result !== 'object' || !('data' in result) || !Array.isArray(result.data) || result.data.length !== 1)
    return undefined
  const item = result.data[0]
  if (!item || typeof item !== 'object')
    return undefined
  const record = item as Record<string, unknown>
  const b64 = typeof record.b64_json === 'string' ? record.b64_json.trim() : undefined
  const url = typeof record.url === 'string' ? record.url.trim() : undefined
  if (!b64 && !url)
    return undefined
  return { ...(b64 ? { b64_json: b64 } : {}), ...(url ? { url } : {}) }
}

export async function readGeneratedImageUrl(fetch: typeof globalThis.fetch, value: string, signal: AbortSignal, providerEndpoint?: string): Promise<Uint8Array> {
  const seen = new Set<string>()
  const providerOrigin = safeOrigin(providerEndpoint)
  let current = imageUrl(value, providerOrigin, true)
  for (let redirect = 0; redirect <= MAX_IMAGE_URL_REDIRECTS; redirect++) {
    if (seen.has(current))
      throw new ImageGenerationError('IMAGE_GENERATION_INVALID_RESPONSE')
    seen.add(current)
    signal.throwIfAborted()
    const response = await fetch(current, {
      method: 'GET',
      redirect: 'manual',
      credentials: 'omit',
      signal,
      headers: { accept: 'image/png,image/*;q=0.8' },
    })
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location')
      await response.body?.cancel().catch(() => {})
      if (!location || redirect === MAX_IMAGE_URL_REDIRECTS)
        throw new ImageGenerationError('IMAGE_GENERATION_INVALID_RESPONSE')
      const previousOrigin = safeOrigin(current)
      current = imageUrl(new URL(location, current).toString(), providerOrigin, previousOrigin !== undefined && previousOrigin === providerOrigin)
      continue
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new ImageGenerationError('IMAGE_GENERATION_INVALID_RESPONSE')
    }
    const declaredLength = Number(response.headers.get('content-length'))
    if (Number.isFinite(declaredLength) && declaredLength > MAX_GENERATED_IMAGE_BYTES) {
      await response.body?.cancel().catch(() => {})
      throw new ImageGenerationError('IMAGE_GENERATION_RESPONSE_TOO_LARGE')
    }
    return normalizeGeneratedImageBytes(await readImageBytes(response, signal), signal)
  }
  throw new ImageGenerationError('IMAGE_GENERATION_INVALID_RESPONSE')
}

function safeOrigin(value: string | undefined): string | undefined {
  if (!value)
    return undefined
  try {
    return new URL(value).origin
  }
  catch { return undefined }
}

function imageUrl(value: string, providerOrigin: string | undefined, allowProviderOrigin: boolean): string {
  if (value.length > MAX_IMAGE_URL_LENGTH)
    throw new ImageGenerationError('IMAGE_GENERATION_INVALID_RESPONSE')
  let parsed: URL
  try {
    parsed = new URL(value)
  }
  catch (cause) {
    throw new ImageGenerationError('IMAGE_GENERATION_INVALID_RESPONSE', { cause })
  }
  if (
    providerOrigin
    && allowProviderOrigin
    && parsed.origin === providerOrigin
    && ['http:', 'https:'].includes(parsed.protocol)
    && !parsed.username
    && !parsed.password
  ) {
    parsed.hash = ''
    return parsed.href
  }
  try {
    const validated = publicWebUrl(value)
    if (validated.protocol !== 'https:')
      throw new ImageGenerationError('IMAGE_GENERATION_INVALID_RESPONSE')
    return validated.href
  }
  catch (cause) {
    if (cause instanceof WebError)
      throw new ImageGenerationError('IMAGE_GENERATION_INVALID_RESPONSE', { cause })
    throw cause
  }
}

function isPngSignature(bytes: Uint8Array): boolean {
  return bytes.byteLength >= PNG_SIGNATURE.byteLength && PNG_SIGNATURE.every((byte, index) => bytes[index] === byte)
}

function detectSupportedImageMime(bytes: Uint8Array): 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' | undefined {
  if (isPngSignature(bytes))
    return 'image/png'
  if (bytes.byteLength >= 3 && bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF)
    return 'image/jpeg'
  if (
    bytes.byteLength >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return 'image/webp'
  }
  if (
    bytes.byteLength >= 6
    && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38
    && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61
  ) {
    return 'image/gif'
  }
  return undefined
}

async function normalizeGeneratedImageBytes(bytes: Uint8Array, signal: AbortSignal): Promise<Uint8Array> {
  if (bytes.byteLength > MAX_GENERATED_IMAGE_BYTES)
    throw new ImageGenerationError('IMAGE_GENERATION_RESPONSE_TOO_LARGE')
  const mimeType = detectSupportedImageMime(bytes)
  if (!mimeType)
    throw new ImageGenerationError('IMAGE_GENERATION_INVALID_RESPONSE')
  if (mimeType === 'image/png')
    return Buffer.isBuffer(bytes) ? new Uint8Array(bytes) : bytes
  signal.throwIfAborted()
  if (process.env.LEXORA_BUDDY_IMAGE_TRANSFORMER) {
    try {
      await runNativeImage(bytes, { operation: 'validate', options: { mimeType } }, signal)
    }
    catch (cause) {
      signal.throwIfAborted()
      if (!(cause instanceof ImageTransformError && cause.code === 'IMAGE_TRANSFORM_UNAVAILABLE'))
        throw new ImageGenerationError('IMAGE_GENERATION_INVALID_RESPONSE', { cause })
    }
  }
  const converted = await convertToPng(Buffer.from(bytes).toString('base64'), mimeType)
  signal.throwIfAborted()
  if (!converted || converted.mimeType !== 'image/png')
    throw new ImageGenerationError('IMAGE_GENERATION_INVALID_RESPONSE')
  const pngBytes = new Uint8Array(Buffer.from(converted.data, 'base64'))
  if (pngBytes.byteLength > MAX_GENERATED_IMAGE_BYTES)
    throw new ImageGenerationError('IMAGE_GENERATION_RESPONSE_TOO_LARGE')
  if (!isPngSignature(pngBytes))
    throw new ImageGenerationError('IMAGE_GENERATION_INVALID_RESPONSE')
  return pngBytes
}

function assertPng(bytes: Uint8Array): Uint8Array {
  if (bytes.byteLength > MAX_GENERATED_IMAGE_BYTES)
    throw new ImageGenerationError('IMAGE_GENERATION_RESPONSE_TOO_LARGE')
  if (!isPngSignature(bytes))
    throw new ImageGenerationError('IMAGE_GENERATION_INVALID_RESPONSE')
  return Buffer.isBuffer(bytes) ? new Uint8Array(bytes) : bytes
}

async function readImageBytes(response: Response, signal: AbortSignal): Promise<Uint8Array> {
  try {
    return await readResponseBytes(response, MAX_GENERATED_IMAGE_BYTES, signal)
  }
  catch (cause) {
    signal.throwIfAborted()
    if (cause instanceof WebError && cause.code === 'WEB_RESPONSE_TOO_LARGE')
      throw new ImageGenerationError('IMAGE_GENERATION_RESPONSE_TOO_LARGE', { cause })
    throw cause
  }
}

export async function validateGeneratedImages(images: readonly { bytes: Uint8Array, mimeType: string }[], signal: AbortSignal): Promise<void> {
  if (!images.length)
    throw new ImageGenerationError('IMAGE_GENERATION_INVALID_RESPONSE')
  for (const image of images) {
    try {
      if (image.mimeType !== 'image/png')
        throw new ImageGenerationError('IMAGE_GENERATION_INVALID_RESPONSE')
      await runNativeImage(image.bytes, { operation: 'validate', options: { mimeType: image.mimeType } }, signal)
    }
    catch (cause) {
      signal.throwIfAborted()
      throw new ImageGenerationError('IMAGE_GENERATION_INVALID_RESPONSE', { cause })
    }
  }
}
