import type { WebContents } from 'electron'
import { Buffer } from 'node:buffer'
import { publicWebUrl } from '../../../platform/network/publicWebTransport'
import { browserFaviconSchema } from '../../../shared/browser/browserDesktopSchemas'

type FaviconPage = Pick<WebContents, 'getURL' | 'isDestroyed'> & Partial<Pick<WebContents, 'executeJavaScriptInIsolatedWorld'>>
interface IconRequest {
  origin: string
  urls: string[]
}

const worldId = 1002
const timeoutMs = 5_000
const dataIcon = /^data:image\/(?:png|x-icon|vnd\.microsoft\.icon|ico);base64,[a-z\d+/]+={0,2}$/i
let revision = 0

function iconRequest(pageUrl: string, urls: string[]): IconRequest | undefined {
  const page = URL.parse(pageUrl)
  if (!page || !['http:', 'https:'].includes(page.protocol) || page.username || page.password)
    return
  const candidates = new Set<string>()
  for (const raw of urls.slice(0, 8)) {
    if (candidates.size === 4)
      break
    if (raw.length <= 128 * 1024 && dataIcon.test(raw)) {
      candidates.add(raw)
      continue
    }
    const url = raw.length <= 4096 && URL.parse(raw)
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || (page.protocol === 'https:' && url.protocol === 'http:'))
      continue
    url.hash = ''
    try {
      candidates.add(url.origin === page.origin ? url.href : publicWebUrl(url.href).href)
    }
    catch {}
  }
  if (candidates.size)
    return { origin: page.origin, urls: [...candidates] }
}

function smallPng(value: unknown): string | undefined {
  const parsed = browserFaviconSchema.safeParse(value)
  if (!parsed.success)
    return
  const base64 = parsed.data.slice('data:image/png;base64,'.length)
  const bytes = Buffer.from(base64, 'base64')
  if (bytes.length < 45 || bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR' || bytes.subarray(-8, -4).toString('ascii') !== 'IEND')
    return
  const width = bytes.readUInt32BE(16)
  const height = bytes.readUInt32BE(20)
  if (width && width <= 32 && height && height <= 32 && bytes.toString('base64') === base64)
    return parsed.data
}

export class BrowserFavicon {
  readonly #page: FaviconPage
  readonly #changed: (dataUrl: string | undefined) => void
  #active?: { id: number, timer: ReturnType<typeof setTimeout> }
  #pending?: IconRequest
  #value?: string
  #disposed = false

  constructor(page: FaviconPage, changed: (dataUrl: string | undefined) => void) {
    this.#page = page
    this.#changed = changed
  }

  update(urls: string[]): void {
    if (this.#disposed || this.#page.isDestroyed())
      return
    const request = iconRequest(this.#page.getURL(), urls)
    if (!request)
      return this.reset()
    if (this.#active) {
      if (!this.#pending)
        void this.#execute(++revision)
      this.#pending = request
      return
    }
    this.#start(request)
  }

  reset(): void {
    this.#pending = undefined
    if (this.#active) {
      clearTimeout(this.#active.timer)
      this.#active = undefined
      void this.#execute(++revision)
    }
    this.#publish(undefined)
  }

  dispose(): void {
    this.#disposed = true
    this.reset()
  }

  #publish(value: string | undefined): void {
    if (this.#value === value)
      return
    this.#value = value
    if (!this.#disposed)
      this.#changed(value)
  }

  #start(request: IconRequest): void {
    const id = ++revision
    const timer = setTimeout(() => {
      void this.#execute(++revision)
      this.#finish(id, undefined)
    }, timeoutMs)
    this.#active = { id, timer }
    void this.#execute(id, request).then(value => this.#finish(id, value))
  }

  #finish(id: number, value: unknown): void {
    if (this.#active?.id !== id)
      return
    clearTimeout(this.#active.timer)
    this.#active = undefined
    const pending = this.#pending
    this.#pending = undefined
    if (this.#page.isDestroyed())
      return
    if (pending)
      this.#start(pending)
    else
      this.#publish(smallPng(value))
  }

  async #execute(id: number, request?: IconRequest): Promise<unknown> {
    if (this.#page.isDestroyed())
      return
    try {
      return await this.#page.executeJavaScriptInIsolatedWorld?.(worldId, [{ code: faviconScript(id, request) }])
    }
    catch {}
  }
}

// 只在原页面隔离世界读取和解码。取消也带版本，防止排队的脚本在导航后才开始执行。
function faviconScript(id: number, request?: IconRequest): string {
  const input = request && { ...request, deadline: Date.now() + timeoutMs }
  return String.raw`(async (id, request) => {
  const key = Symbol.for('lexora.browser.favicon')
  if (globalThis[key]?.id >= id) return
  globalThis[key]?.controller?.abort()
  const controller = new AbortController()
  globalThis[key] = { id, controller }
  if (!request || location.origin !== request.origin) return

  function png(view) {
    return view.byteLength >= 33 && view.getUint32(0) === 0x89504e47 && view.getUint32(4) === 0x0d0a1a0a
      && view.getUint32(8) === 13 && view.getUint32(12) === 0x49484452
      && view.getUint32(16) > 0 && view.getUint32(16) <= 512 && view.getUint32(20) > 0 && view.getUint32(20) <= 512
  }

  function rasterType(bytes) {
    const view = new DataView(bytes.buffer, 0, bytes.length)
    if (png(view)) return 'image/png'
    if (bytes.length < 22 || view.getUint32(0) !== 0x00000100) return
    const count = view.getUint16(4, true)
    const end = 6 + 16 * count
    if (!count || count > 32 || end > bytes.length) return
    for (let i = 6; i < end; i += 16) {
      const width = bytes[i] || 256, height = bytes[i + 1] || 256
      const size = view.getUint32(i + 8, true), start = view.getUint32(i + 12, true)
      if (start < end || start + size > bytes.length) return
      const frame = new DataView(bytes.buffer, start, size)
      if (png(frame) && frame.getUint32(16) === width && frame.getUint32(20) === height) continue
      if (size < 40 || ![40, 108, 124].includes(frame.getUint32(0, true))
        || frame.getInt32(4, true) !== width || frame.getInt32(8, true) !== height * 2
        || ![0, 3].includes(frame.getUint32(16, true))) return
    }
    return 'image/x-icon'
  }

  const limit = 256 * 1024
  for (const url of request.urls) {
    const remaining = request.deadline - Date.now()
    if (remaining <= 0 || controller.signal.aborted) return
    const attempt = new AbortController()
    const signal = AbortSignal.any([controller.signal, attempt.signal, AbortSignal.timeout(Math.min(1800, remaining))])
    let bitmap
    try {
      const response = await fetch(url, { mode: 'cors', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', signal })
      const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
      if (!response.ok || !response.body || Number(response.headers.get('content-length')) > limit
        || (mime && !['image/png', 'image/x-icon', 'image/vnd.microsoft.icon', 'image/ico', 'application/octet-stream'].includes(mime))) continue
      const reader = response.body.getReader()
      const bytes = new Uint8Array(limit)
      let length = 0
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (length + value.length > limit) throw new RangeError()
        bytes.set(value, length)
        length += value.length
      }
      signal.throwIfAborted()
      const body = bytes.subarray(0, length)
      const type = rasterType(body)
      if (!type) continue
      bitmap = await createImageBitmap(new Blob([body], { type }))
      signal.throwIfAborted()
      if (!bitmap.width || !bitmap.height || bitmap.width > 512 || bitmap.height > 512) continue
      const canvas = document.createElement('canvas')
      const scale = Math.min(32 / bitmap.width, 32 / bitmap.height)
      canvas.width = Math.max(1, Math.round(bitmap.width * scale))
      canvas.height = Math.max(1, Math.round(bitmap.height * scale))
      canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height)
      return canvas.toDataURL('image/png')
    } catch {} finally {
      attempt.abort()
      bitmap?.close()
    }
  }
})(${id}, ${JSON.stringify(input)})`
}
