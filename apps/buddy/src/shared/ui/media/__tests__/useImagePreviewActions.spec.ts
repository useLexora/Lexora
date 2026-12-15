import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { effectScope } from 'vue'
import { copyPreviewSource, useImagePreviewActions } from '../useImagePreviewActions'

const writeImage = vi.hoisted(() => vi.fn())
vi.mock('@/platform/desktop/desktopApi', () => ({ requireDesktopApi: () => ({ clipboard: { writeImage } }) }))

const remote = 'https://example.com/photo.jpg'
const png = new Blob([new Uint8Array([1, 2])], { type: 'image/png' })
const decode = vi.fn()
const close = vi.fn()
let scope: ReturnType<typeof effectScope>

beforeEach(() => {
  scope = effectScope()
  vi.stubGlobal('fetch', vi.fn(async () => new Response(png)))
  vi.stubGlobal('Image', class { decode = decode })
  vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 2, height: 1, close })))
  vi.stubGlobal('OffscreenCanvas', class {
    getContext() { return { drawImage: vi.fn() } }
    async convertToBlob() { return png }
  })
})

afterEach(() => {
  scope.stop()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

it.each(['lexora-artifact://inline-image/?conversationId=t&artifactId=a', 'lexora-artifact://preview/a', 'lexora-file://task-media/?conversationId=t&path=a.jpg', 'lexora-file://media/?path=a.jpg'])('copies %s as PNG', async (src) => {
  const { signal } = new AbortController()
  await copyPreviewSource(src, signal)
  expect(fetch).toHaveBeenCalledWith(src, { signal, cache: 'no-store' })
  expect(writeImage).toHaveBeenCalledWith(new Uint8Array([1, 2]))
  expect(close).toHaveBeenCalledOnce()
})

it('requests anonymous image access without a referrer or a network fetch', async () => {
  await copyPreviewSource(remote, new AbortController().signal)
  expect(fetch).not.toHaveBeenCalled()
  expect(createImageBitmap).toHaveBeenCalledWith(expect.objectContaining({ src: remote, crossOrigin: 'anonymous', referrerPolicy: 'no-referrer' }))
  expect(writeImage).toHaveBeenCalledOnce()
})

it('reports denied access without writing to the clipboard', async () => {
  decode.mockRejectedValueOnce(new Error('denied'))
  const actions = scope.run(() => useImagePreviewActions(() => remote, () => 'photo.jpg'))!
  await actions.copy()
  expect(actions.feedback.value).toBe('desktop.imagePreview.remoteFailed')
  expect(writeImage).not.toHaveBeenCalled()
  expect(actions.busy.value).toBe(false)
})

it.each([[remote, 'photo.png'], ['lexora-artifact://preview/a', 'photo.jpg']])('names downloaded images according to the format for %s', async (src, expected) => {
  const link = { click: vi.fn(), download: '' }
  vi.stubGlobal('document', { createElement: () => link })
  const actions = scope.run(() => useImagePreviewActions(() => src, () => 'photo.jpg'))!
  await actions.save()
  expect(link.click).toHaveBeenCalledOnce()
  expect(link.download).toBe(expected)
})
