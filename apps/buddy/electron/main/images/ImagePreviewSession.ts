import type { OpenedImage } from '../../shared/imagePreview'
import { randomUUID } from 'node:crypto'
import { readResponseBytes } from '../../../platform/network/publicWebTransport'
import { inferFileMimeType, isImageMimeType } from '../../../shared/files/fileMimeTypes'
import { imageOrigin } from '../../../shared/files/imagePreview'
import { detectSupportedImageMime } from '../../../shared/images/imageSignature'

const maxBytes = 64 * 1024 * 1024
const extensions: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/svg+xml': 'svg',
  'image/x-icon': 'ico',
}

export function imageFileName(input: string, mimeType: string) {
  const leaf = input.split(/[\\/]/).at(-1) ?? ''
  const clean = leaf.replace(/[\p{Cc}<>:"|?*\u202A-\u202E\u2066-\u2069]/gu, '_').trim().replace(/^[. ]+|[. ]+$/g, '')
  const suffix = inferFileMimeType(clean) === mimeType ? clean.slice(clean.lastIndexOf('.') + 1) : extensions[mimeType] ?? mimeType.slice(6)
  let stem = clean.replace(/\.[^.]+$/, '').slice(0, 60).trim() || 'image'
  if (/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(stem))
    stem = `_${stem}`
  return `${stem}.${suffix}`
}

async function readImage(response: Response, signal: AbortSignal, remote: boolean) {
  const limit = remote ? 32 * 1024 * 1024 : maxBytes
  const mimeType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
  if (response.status !== 200 || !mimeType || !isImageMimeType(mimeType) || Number(response.headers.get('content-length')) > limit || !response.body) {
    await response.body?.cancel()
    throw new Error('Invalid image response')
  }
  const bytes = await readResponseBytes(response, limit, signal)
  if (!bytes.length || (response.headers.has('content-length') && Number(response.headers.get('content-length')) !== bytes.length))
    throw new Error('Incomplete image')
  if (remote && detectSupportedImageMime(bytes) !== mimeType)
    throw new Error('Invalid remote image format')
  return new Blob([Uint8Array.from(bytes)], { type: mimeType })
}

export type PreviewReader = (url: URL, signal: AbortSignal, method?: 'GET' | 'HEAD') => Promise<Response>

interface Snapshot extends OpenedImage {
  authorize: () => Promise<void>
  image: Blob
}

// Only the trusted owner can prepare/release an image. The viewer receives a
// separate, unguessable, read-only URL with the lifetime of the current selection.
export class ImagePreviewSession {
  #active?: { token: string, controller: AbortController, snapshot?: Snapshot }

  async open(token: string, src: string, name: string | undefined, load: PreviewReader): Promise<OpenedImage> {
    this.release()
    const controller = new AbortController()
    this.#active = { token, controller }
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)])
    try {
      const url = new URL(src)
      if (!imageOrigin(url))
        throw new Error('Unsupported image source')
      const response = await load(url, signal)
      const image = await readImage(response, signal, url.protocol === 'https:')
      signal.throwIfAborted()
      const filename = url.protocol !== 'https:' && response.headers.get('x-lexora-image-name')
      const opened = {
        token,
        src: `lexora-attachment://opened-image/${randomUUID()}`,
        name: imageFileName((filename && decodeURIComponent(filename)) || name || 'image', image.type),
        mimeType: image.type,
      }
      const authorize = async () => {
        controller.signal.throwIfAborted()
        if (url.protocol === 'lexora-file:' || url.protocol === 'lexora-artifact:') {
          // Recheck the service's current grant, never use a second GET for export.
          const check = await load(url, AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]), 'HEAD')
          if (!check.ok || check.headers.get('content-type') !== image.type)
            throw new Error('Image access revoked')
        }
        controller.signal.throwIfAborted()
      }
      this.#active.snapshot = { ...opened, image, authorize }
      return opened
    }
    catch (error) {
      controller.abort()
      if (this.#active?.controller === controller)
        this.#active = undefined
      throw error
    }
  }

  async response(src: string, checkAccess = false) {
    const current = this.#active?.snapshot
    if (!current || current.src !== src)
      return new Response(null, { status: 404 })
    if (checkAccess) {
      try {
        await current.authorize()
      }
      catch {
        return new Response(null, { status: 403 })
      }
    }
    return new Response(current.image, { headers: {
      'cache-control': 'private, no-store',
      'content-security-policy': 'default-src \'none\'; img-src data:; style-src \'unsafe-inline\'; sandbox',
      'x-content-type-options': 'nosniff',
    } })
  }

  current(token: string) {
    const snapshot = this.#active?.snapshot
    if (!snapshot || snapshot.token !== token)
      throw new Error('Image preview expired')
    return snapshot
  }

  release(token?: string) {
    if (token !== undefined && token !== this.#active?.token)
      return
    this.#active?.controller.abort()
    this.#active = undefined
  }
}
