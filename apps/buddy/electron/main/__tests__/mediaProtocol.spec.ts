import { Buffer } from 'node:buffer'
import { chmod, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveMediaPreview } from '../../../service/src/files/resolveMediaPreview'
import { artifactsRpc } from '../../../shared/artifacts/artifactApi'
import { FileReadError } from '../../../shared/files/fileReadError'
import { taskFileMediaUrl } from '../../../shared/files/mediaPreview'
import { taskFilesRpc } from '../../../shared/files/taskFileApi'
import { createMediaResponse, handleMediaRequest } from '../mediaProtocol'

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

async function fixture(bytes = Buffer.from('0123456789'), name = 'clip.mp4') {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lexora-media-')))
  directories.push(root)
  const path = join(root, name)
  await writeFile(path, bytes)
  const resolve = () => resolveMediaPreview(root, path)
  const request = (range?: string, method = 'GET', signal?: AbortSignal) => new Request('lexora-artifact://media/clip', {
    method,
    signal,
    headers: range === undefined ? {} : { range },
  })
  return { root, path, resolve, request }
}

describe('controlled media protocol', () => {
  it.each([
    ['FILE_NOT_FOUND', 404],
    ['FILE_ACCESS_DENIED', 403],
    ['FILE_TOO_LARGE', 413],
    ['FILE_UNSUPPORTED', 415],
    ['FILE_CHANGED', 409],
    ['FILE_READ_FAILED', 500],
  ] as const)('preserves %s for GET and HEAD diagnostics', async (code, status) => {
    for (const method of ['GET', 'HEAD']) {
      const response = await handleMediaRequest(new Request('lexora-artifact://preview/missing', { method }), {
        request: async () => { throw new FileReadError(code) },
      })
      expect(response.status).toBe(status)
      expect(response.headers.get('x-lexora-error-code')).toBe(code)
      expect(response.body).toBeNull()
    }
  })

  it('streams task media with raw encoded paths and rechecks authorization before returning bytes', async () => {
    const f = await fixture(Buffer.from('0123456789'), '动画 #1 %20.mp4')
    const target = { conversationId: 'task', path: f.path }
    const url = taskFileMediaUrl(target)
    let revoked = false
    let resolutions = 0
    const runtime = {
      request: async (method: string, input: unknown) => {
        expect(method).toBe(taskFilesRpc.resolveMedia.method)
        expect(input).toEqual(target)
        if (revoked && ++resolutions === 2)
          throw new FileReadError('FILE_ACCESS_DENIED')
        return f.resolve()
      },
    }
    const response = await handleMediaRequest(new Request(url, { headers: { range: 'bytes=2-5' } }), runtime)
    expect(response.status).toBe(206)
    expect(await response.text()).toBe('2345')
    revoked = true
    const denied = await handleMediaRequest(new Request(url), runtime)
    expect(denied.status).toBe(403)
    expect(denied.body).toBeNull()
  })

  it.each([
    'lexora-file://task-media/?conversationId=task&path=/tmp/clip.mp4&path=/other.mp4',
    'lexora-file://task-media/clip.mp4?conversationId=task',
    'lexora-file://task-media/?conversationId=task&path=/tmp/clip.mp4&root=/tmp',
  ])('rejects ambiguous task media targets: %s', async (url) => {
    const f = await fixture()
    const response = await handleMediaRequest(new Request(url), { request: f.resolve })
    expect(response.status).toBe(400)
    expect(response.body).toBeNull()
  })

  it('streams SVG images with sandbox headers on the existing image endpoint', async () => {
    const bytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="48"/>')
    const f = await fixture(bytes, 'preview.svg')
    const response = await handleMediaRequest(new Request('lexora-artifact://preview/image-id?v=1'), { request: f.resolve })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('image/svg+xml')
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(response.headers.get('content-security-policy')).toBe('default-src \'none\'; img-src data:; style-src \'unsafe-inline\'; sandbox')
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes)
  })

  it('streams inline artifact images with their conversation and viewing branch', async () => {
    const bytes = Buffer.from('image bytes')
    const f = await fixture(bytes, 'screenshot.png')
    const runtime = {
      request: async (method: string, input: unknown) => {
        expect(method).toBe(artifactsRpc.resolveInlineImage.method)
        expect(input).toEqual({ conversationId: 'task', branchId: 'branch', artifactId: 'screenshot' })
        return f.resolve()
      },
    }
    const url = 'lexora-artifact://inline-image/?conversationId=task&branchId=branch&artifactId=screenshot'
    const response = await handleMediaRequest(new Request(url), runtime)
    expect(response.status).toBe(200)
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes)
    const malformed = await handleMediaRequest(new Request(`${url}&path=/tmp/screenshot.png`), runtime)
    expect(malformed.status).toBe(400)
  })

  it('rejects non-image artifacts on the existing image endpoint', async () => {
    const f = await fixture()
    const response = await handleMediaRequest(new Request('lexora-artifact://preview/clip'), { request: f.resolve })
    expect(response.status).toBe(415)
    expect(response.body).toBeNull()
  })

  it.each([
    [undefined, 200, '0123456789', null],
    ['bytes=2-5', 206, '2345', 'bytes 2-5/10'],
    ['bytes=7-', 206, '789', 'bytes 7-9/10'],
    ['bytes=-3', 206, '789', 'bytes 7-9/10'],
    ['bytes=7-999', 206, '789', 'bytes 7-9/10'],
  ])('streams the selected bytes for %s', async (range, status, body, contentRange) => {
    const f = await fixture()
    const response = await createMediaResponse(f.request(range), f.resolve)
    expect(response.status).toBe(status)
    expect(response.headers.get('content-range')).toBe(contentRange)
    expect(response.headers.get('content-length')).toBe(String(body.length))
    expect(response.headers.get('accept-ranges')).toBe('bytes')
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(response.headers.get('content-type')).toBe('video/mp4')
    expect(await response.text()).toBe(body)
  })

  it.each(['bytes=10-', 'bytes=5-2', 'bytes=-0', 'bytes=0-1,4-5', 'items=0-1', 'bytes=-', 'bytes=9007199254740992-', 'bytes=-9007199254740992', 'bytes=0-9007199254740992'])('rejects invalid or unsatisfiable ranges: %s', async (range) => {
    const f = await fixture()
    const response = await createMediaResponse(f.request(range), f.resolve)
    expect(response.status).toBe(416)
    expect(response.headers.get('content-range')).toBe('bytes */10')
    expect(await response.text()).toBe('')
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('reports actual OS read denial for GET and HEAD without reading bytes', async () => {
    const f = await fixture()
    await chmod(f.path, 0)
    try {
      for (const method of ['GET', 'HEAD']) {
        const response = await createMediaResponse(f.request(undefined, method), f.resolve)
        expect(response.status).toBe(403)
        expect(response.headers.get('x-lexora-error-code')).toBe('FILE_ACCESS_DENIED')
        expect(response.body).toBeNull()
      }
    }
    finally { await chmod(f.path, 0o600) }
  })

  it('returns metadata for HEAD, including empty files, without a response body', async () => {
    const f = await fixture()
    const response = await createMediaResponse(f.request('bytes=999-', 'HEAD'), f.resolve)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-length')).toBe('10')
    expect(response.body).toBeNull()
    await writeFile(f.path, '')
    const empty = await createMediaResponse(f.request(), f.resolve)
    expect(empty.status).toBe(200)
    expect(empty.body).toBeNull()
    expect((await createMediaResponse(f.request('bytes=0-'), f.resolve)).status).toBe(416)
  })

  it('diagnoses file replacement between metadata resolution and native open', async () => {
    const f = await fixture()
    let replaced = false
    const response = await createMediaResponse(f.request(), async () => {
      const snapshot = await f.resolve()
      if (!replaced) {
        replaced = true
        await rename(f.path, join(f.root, 'original.mp4'))
        await writeFile(f.path, 'substitute')
      }
      return snapshot
    })
    expect(response.status).toBe(409)
    expect(response.headers.get('x-lexora-error-code')).toBe('FILE_CHANGED')
    expect(response.body).toBeNull()
  })

  it('rejects file replacement and symlink escape even when the resolver returns a stale snapshot', async () => {
    const f = await fixture()
    const snapshot = await f.resolve()
    await rename(f.path, join(f.root, 'original.mp4'))
    await writeFile(f.path, 'substitute')
    expect((await createMediaResponse(f.request(), async () => snapshot)).status).toBe(500)
    await rm(f.path)
    const outside = await fixture(Buffer.from('private'))
    await symlink(outside.path, f.path)
    expect((await createMediaResponse(f.request(), async () => snapshot)).status).toBe(500)
  })

  it('rejects a same-size directory swap even when the original path identity is restored at ready', async () => {
    const f = await fixture()
    const name = 'clip.mp4'
    const original = join(f.root, 'original')
    const replacement = join(f.root, 'replacement')
    const parked = join(f.root, 'parked')
    await mkdir(original)
    await mkdir(replacement)
    await writeFile(join(original, name), Buffer.alloc(32 * 1024, 1))
    await writeFile(join(replacement, name), Buffer.alloc(32 * 1024, 2))
    const resolve = () => resolveMediaPreview(original, join(original, name))
    let swapped = false
    const restore = async () => {
      if (!swapped)
        return
      await rename(original, replacement)
      await rename(parked, original)
      swapped = false
    }
    let resolutions = 0
    try {
      const response = await createMediaResponse(f.request(), async () => {
        if (++resolutions === 1) {
          const preview = await resolve()
          await rename(original, parked)
          await rename(replacement, original)
          swapped = true
          return preview
        }
        await restore()
        return resolve()
      })
      expect(response.status).toBe(500)
      expect(response.body).toBeNull()
    }
    finally { await restore() }
  })

  it('rejects missing, unsupported and non-regular files', async () => {
    const f = await fixture()
    await rm(f.path)
    expect((await createMediaResponse(f.request(), f.resolve)).status).toBe(404)
    await mkdir(f.path)
    expect((await createMediaResponse(f.request(), f.resolve)).status).toBe(415)
    const text = join(f.root, 'note.txt')
    await writeFile(text, 'not media')
    expect((await createMediaResponse(f.request(), () => resolveMediaPreview(f.root, text))).status).toBe(415)
    expect((await createMediaResponse(f.request(undefined, 'POST'), f.resolve)).status).toBe(405)
  })

  it('closes playback streams when the consumer cancels or the request aborts', async () => {
    const f = await fixture(Buffer.alloc(256 * 1024, 7))
    const response = await createMediaResponse(f.request(), f.resolve)
    const reader = response.body!.getReader()
    const chunk = (await reader.read()).value!
    expect(chunk.byteLength).toBeGreaterThan(0)
    await reader.cancel()
    expect((await reader.read()).done).toBe(true)
    const abort = new AbortController()
    const aborted = await createMediaResponse(f.request(undefined, 'GET', abort.signal), f.resolve)
    const abortedReader = aborted.body!.getReader()
    await abortedReader.read()
    abort.abort()
    await expect(abortedReader.read()).rejects.toThrow('MEDIA_REQUEST_ABORTED')
    await rm(f.path)
  })

  it('rejects oversized image URLs as bad requests', async () => {
    const f = await fixture(Buffer.from('image'), 'image.png')
    const response = await handleMediaRequest(new Request(`lexora-artifact://preview/id?v=${'a'.repeat(32_768)}`), { request: f.resolve })
    expect(response.status).toBe(400)
    expect(response.body).toBeNull()
  })

  it('rejects arbitrary path URLs before resolving a file', async () => {
    const runtime = {
      request: async () => {
        throw new Error('not authorized')
      },
    }
    for (const url of ['lexora-file://media/etc/passwd', 'lexora-file://media/?path=/etc/passwd', 'lexora-artifact://media/id?path=/etc/passwd']) {
      const response = await handleMediaRequest(new Request(url), runtime)
      expect([400, 404]).toContain(response.status)
    }
  })
})

it('limits the image session reader to images and exposes only an encoded leaf name', async () => {
  const clip = await fixture()
  const request = (path: string) => new Request(taskFileMediaUrl({ conversationId: 'task', path }))
  const denied = await handleMediaRequest(request(clip.path), { request: clip.resolve }, undefined, true)
  expect(denied.status).toBe(415)
  expect(denied.body).toBeNull()
  const image = await fixture(Buffer.from('image'), '封面 #1.png')
  const allowed = await handleMediaRequest(request(image.path), { request: image.resolve }, undefined, true)
  expect(allowed.headers.get('x-lexora-image-name')).toBe(encodeURIComponent('封面 #1.png'))
  expect(await allowed.text()).toBe('image')
})

it.each([
  ['lexora-file://skill-preview/?id=skill&path=missing.png', 'ENOENT'],
  ['lexora-file://skill-preview/?id=skill&path=missing.png', 'SKILL_NOT_FOUND'],
  ['lexora-file://media/?spaceId=space&directoryId=dir&revision=1&path=a.png', 'VALIDATION_FAILED'],
])('maps a lost preview target to 404 for %s (%s)', async (url, code) => {
  const response = await handleMediaRequest(new Request(url), {
    request: async () => {
      throw Object.assign(new Error('RPC failed'), { code: -32000, data: { code } })
    },
  })
  expect(response.status).toBe(404)
  expect(response.headers.get('x-lexora-error-code')).toBe('FILE_NOT_FOUND')
  expect(response.body).toBeNull()
})
