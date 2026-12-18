import type { WebContents } from 'electron'
import { Buffer } from 'node:buffer'
import { setImmediate } from 'node:timers/promises'
import { createContext, runInContext } from 'node:vm'
import { deferred } from '@buddy-tests/deferred'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BrowserFavicon } from '../BrowserFavicon'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO/aU1cAAAAASUVORK5CYII=', 'base64')
const dataUrl = `data:image/png;base64,${png.toString('base64')}`
const iconUrl = 'https://page.example/favicon.ico'

function ico(frame: Buffer) {
  const header = Buffer.alloc(22)
  header.set([0, 0, 1, 0, 1, 0, 1, 1, 0, 0, 1, 0, 32, 0])
  header.writeUInt32LE(frame.length, 14)
  header.writeUInt32LE(header.length, 18)
  return Buffer.concat([header, frame])
}

function response(bytes = png, mime = 'image/png') {
  return new Response(new Uint8Array(bytes), { headers: { 'content-type': mime } })
}

function fixture(pageUrl = 'https://page.example/') {
  const changes: (string | undefined)[] = []
  const decoded: string[] = []
  const draws: number[][] = []
  const location = new URL(pageUrl)
  const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => response())
  const world = createContext({
    location,
    fetch,
    AbortController,
    AbortSignal,
    Blob,
    createImageBitmap: async (blob: Blob) => {
      decoded.push(blob.type)
      return { width: 128, height: 64, close() {} }
    },
    document: {
      createElement: () => ({
        getContext: () => ({ drawImage: (_bitmap: unknown, ...dimensions: number[]) => draws.push(dimensions) }),
        toDataURL: (type: string) => type === 'image/png' ? dataUrl : undefined,
      }),
    },
  })
  const execute = vi.fn<WebContents['executeJavaScriptInIsolatedWorld']>(async (id, [source], userGesture) => {
    if (id <= 999 || userGesture)
      throw new Error('Expected an isolated world without user activation')
    return runInContext(source.code, world)
  })
  const favicon = new BrowserFavicon({ getURL: () => location.href, isDestroyed: () => false, executeJavaScriptInIsolatedWorld: execute }, value => changes.push(value))
  return { changes, decoded, draws, execute, favicon, fetch, location }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('browser favicon', () => {
  it.each([
    { url: iconUrl, bytes: ico(png), mime: 'image/vnd.microsoft.icon', type: 'image/x-icon' },
    { url: dataUrl, bytes: png, mime: 'image/png', type: 'image/png' },
    { url: 'http://127.0.0.1:8080/favicon.png', bytes: png, mime: 'application/octet-stream', type: 'image/png' },
  ])('decodes $mime in the owning page and projects only a small PNG', async ({ url, bytes, mime, type }) => {
    const f = fixture(url.startsWith('http:') ? url : undefined)
    f.fetch.mockResolvedValueOnce(response(bytes, mime))
    f.favicon.update([url])
    await setImmediate()
    expect(f.changes).toEqual([dataUrl])
    expect(f.decoded).toEqual([type])
    expect(f.draws).toEqual([[0, 0, 32, 16]])
    expect(f.fetch.mock.calls[0]).toEqual([url, expect.objectContaining({ mode: 'cors', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer' })])
  })

  it('only attempts permitted cross-origin candidates and clears the icon for non-web pages', async () => {
    const f = fixture()
    const cdn = 'https://cdn.example/logo.png'
    f.favicon.update([
      'file:///icon.png',
      'javascript:alert(1)',
      'data:image/svg+xml;base64,PHN2Zy8+',
      'https://user:secret@page.example/icon',
      'https://127.0.0.1/icon',
      'https://192.168.1.1/',
      'http://page.example/icon',
      cdn,
    ])
    await setImmediate()
    f.location.href = 'about:blank'
    f.favicon.update([iconUrl])
    f.location.href = 'file:///index.html'
    f.favicon.update([dataUrl])
    await setImmediate()
    expect(f.fetch.mock.calls.map(([url]) => url)).toEqual([cdn])
    expect(f.changes).toEqual([dataUrl, undefined])
  })

  it('limits unique attempts and rejects oversized streams, executable content and oversized PNG or ICO frames before decoding', async () => {
    const f = fixture()
    f.favicon.update([iconUrl])
    await setImmediate()
    const oversized = Buffer.from(png)
    oversized.writeUInt32BE(100_000, 16)
    f.fetch.mockResolvedValueOnce(response(Buffer.concat([png, Buffer.alloc(256 * 1024)])))
      .mockResolvedValueOnce(response(Buffer.from('<svg onload="alert(1)"/>')))
      .mockResolvedValueOnce(response(oversized))
      .mockResolvedValueOnce(response(ico(oversized), 'image/x-icon'))
    f.favicon.update(['1', '1#duplicate', '2', '3', '4', '5'].map(key => `${iconUrl}?${key}`))
    await setImmediate()
    expect(f.fetch.mock.calls.map(([url]) => url)).toEqual([iconUrl, ...['1', '2', '3', '4'].map(key => `${iconUrl}?${key}`)])
    expect(f.decoded).toEqual(['image/png'])
    expect(f.changes).toEqual([dataUrl, undefined])
  })

  it('does not forward unexpected world output, malformed images or over-budget data URLs', async () => {
    const f = fixture()
    const oversized = Buffer.from(png)
    oversized.writeUInt32BE(512, 20)
    for (const result of [iconUrl, 'data:text/html;base64,PHN2Zy8+', 'data:image/png;base64,iVBORw0KGgo=', `data:image/png;base64,${oversized.toString('base64')}`, dataUrl.slice(0, -1) + 'A'.repeat(32_768)]) {
      f.execute.mockResolvedValueOnce(result)
      f.favicon.update([iconUrl])
      await setImmediate()
    }
    expect(f.changes).toEqual([])
  })

  it('aborts obsolete work and keeps only the latest batch, with serial fallback after CORS failure', async () => {
    const f = fixture()
    f.fetch.mockImplementationOnce((_url, { signal }) => new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(signal.reason))))
      .mockRejectedValueOnce(new TypeError('CORS'))
    f.favicon.update([iconUrl])
    for (let index = 1; index <= 10; index++)
      f.favicon.update([`https://cdn.example/${index}`, dataUrl])
    await setImmediate()
    expect(f.fetch.mock.calls.map(([url]) => url)).toEqual([iconUrl, 'https://cdn.example/10', dataUrl])
    expect(f.changes).toEqual([dataUrl])
  })

  it('clears synchronously on reset and ignores late responses across navigation and disposal', async () => {
    const f = fixture()
    f.favicon.update([iconUrl])
    await setImmediate()
    const old = deferred<unknown>()
    f.execute.mockReturnValueOnce(old.promise)
    f.favicon.update([iconUrl])
    f.favicon.reset()
    expect(f.changes).toEqual([dataUrl, undefined])
    f.location.href = 'https://next.example/'
    f.favicon.update([dataUrl])
    await setImmediate()
    old.resolve(undefined)
    await setImmediate()
    expect(f.changes).toEqual([dataUrl, undefined, dataUrl])
    const late = deferred<unknown>()
    f.execute.mockReturnValueOnce(late.promise)
    f.favicon.update([dataUrl])
    f.favicon.dispose()
    f.favicon.update([iconUrl])
    late.resolve(undefined)
    await setImmediate()
    expect(f.changes).toEqual([dataUrl, undefined, dataUrl])
  })

  it('falls back on a stalled renderer and never publishes its late result', async () => {
    const f = fixture()
    f.favicon.update([iconUrl])
    await setImmediate()
    vi.useFakeTimers()
    const stalled = deferred<unknown>()
    f.execute.mockReturnValueOnce(stalled.promise)
    f.favicon.update([iconUrl])
    await vi.advanceTimersByTimeAsync(5_001)
    stalled.resolve(dataUrl)
    await vi.advanceTimersByTimeAsync(0)
    expect(f.changes).toEqual([dataUrl, undefined])
  })
})
