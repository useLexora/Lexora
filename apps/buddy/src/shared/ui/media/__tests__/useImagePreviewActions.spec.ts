import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { effectScope } from 'vue'
import { copyPreviewSource, previewPng, useImagePreviewActions } from '../useImagePreviewActions'

const writeImage = vi.hoisted(() => vi.fn())
vi.mock('@/platform/desktop/desktopApi', () => ({ requireDesktopApi: () => ({ clipboard: { writeImage } }) }))

const opened = 'lexora-attachment://opened-image/current'
const remote = 'https://example.com/photo.jpg'
const png = new Blob([new Uint8Array([1, 2])], { type: 'image/png' })
const close = vi.fn()
let scope: ReturnType<typeof effectScope>

beforeEach(() => {
  scope = effectScope()
  vi.stubGlobal('fetch', vi.fn(async () => new Response(png)))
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

it.each(['lexora-artifact://inline-image/?conversationId=t&artifactId=a', 'lexora-artifact://preview/a', 'lexora-file://task-media/?conversationId=t&path=a.jpg', 'lexora-file://media/?path=a.jpg', remote])('never fetches the original %s from the renderer', async (src) => {
  await expect(copyPreviewSource(src, new AbortController().signal)).rejects.toThrow()
  expect(fetch).not.toHaveBeenCalled()
  expect(writeImage).not.toHaveBeenCalled()
})

it('copies the current snapshot as PNG', async () => {
  const src = opened
  const { signal } = new AbortController()
  await copyPreviewSource(src, signal)
  expect(fetch).toHaveBeenCalledWith(src, { signal, cache: 'no-store' })
  expect(writeImage).toHaveBeenCalledWith(new Uint8Array([1, 2]))
  expect(close).toHaveBeenCalledOnce()
})

it('shares the PNG conversion with explicit export and closes the bitmap', async () => {
  expect(await previewPng(opened, new AbortController().signal)).toBe(png)
  expect(writeImage).not.toHaveBeenCalled()
  expect(close).toHaveBeenCalledOnce()
})

it('rejects an oversized bitmap without writing to the clipboard', async () => {
  vi.mocked(createImageBitmap).mockResolvedValueOnce({ width: 8193, height: 8192, close } as ImageBitmap)
  await expect(copyPreviewSource(opened, new AbortController().signal)).rejects.toThrow()
  expect(writeImage).not.toHaveBeenCalled()
  expect(close).toHaveBeenCalledOnce()
})

it('reports failures and clears feedback on cancellation', async () => {
  const perform = vi.fn().mockResolvedValueOnce('failed').mockResolvedValueOnce('cancelled')
  const actions = scope.run(() => useImagePreviewActions(() => opened, perform))!
  await actions.run('copy')
  expect(actions.feedback.value).toBe('desktop.imagePreview.copyFailed')
  expect(actions.busy.value).toBe(false)
  await actions.run('save')
  expect(actions.feedback.value).toBeUndefined()
  expect(actions.busy.value).toBe(false)
})

it('does not copy a stale bitmap after switching images', async () => {
  const controller = new AbortController()
  vi.mocked(createImageBitmap).mockImplementationOnce(async () => {
    controller.abort()
    return { width: 10, height: 10, close } as ImageBitmap
  })
  await expect(copyPreviewSource(opened, controller.signal)).rejects.toThrow()
  expect(writeImage).not.toHaveBeenCalled()
  expect(close).toHaveBeenCalledOnce()
})
