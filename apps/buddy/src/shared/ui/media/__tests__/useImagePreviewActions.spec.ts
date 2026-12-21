import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { effectScope } from 'vue'
import { copyPreviewSource, previewPng, useImagePreviewActions } from '../useImagePreviewActions'

const writeImage = vi.hoisted(() => vi.fn())
vi.mock('@/platform/desktop/desktopApi', () => ({ requireDesktopApi: () => ({ clipboard: { writeImage } }) }))

const opened = 'lexora-attachment://opened-image/current'
const remote = 'https://example.com/photo.jpg'
const png = new Blob([new Uint8Array([1, 2])], { type: 'image/png' })
const decode = vi.fn()
const image = { naturalWidth: 2, naturalHeight: 1, src: '', decode }
let scope: ReturnType<typeof effectScope>

beforeEach(() => {
  scope = effectScope()
  image.naturalWidth = 2
  image.naturalHeight = 1
  vi.stubGlobal('Image', class {
    constructor() { return image }
  })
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
  expect(decode).not.toHaveBeenCalled()
  expect(writeImage).not.toHaveBeenCalled()
})

it('copies the current snapshot as PNG', async () => {
  const src = opened
  const { signal } = new AbortController()
  await copyPreviewSource(src, signal)
  expect(image.src).toBe(src)
  expect(writeImage).toHaveBeenCalledWith(new Uint8Array([1, 2]))
})

it('produces PNG bytes for export without replacing the clipboard', async () => {
  expect(await previewPng(opened, new AbortController().signal)).toEqual(new Uint8Array([1, 2]))
  expect(writeImage).not.toHaveBeenCalled()
})

it('rejects an oversized bitmap without writing to the clipboard', async () => {
  image.naturalWidth = 8193
  image.naturalHeight = 8192
  await expect(copyPreviewSource(opened, new AbortController().signal)).rejects.toThrow()
  expect(writeImage).not.toHaveBeenCalled()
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
  decode.mockImplementationOnce(async () => controller.abort())
  await expect(copyPreviewSource(opened, controller.signal)).rejects.toThrow()
  expect(writeImage).not.toHaveBeenCalled()
})
