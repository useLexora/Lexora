// @vitest-environment jsdom
import type { ImagePreviewRequest, ImagePreviewResponse, ImagePreviewView } from '../imagePreviewChannel'
import { expect, it, vi } from 'vitest'
import { effectScope, nextTick, ref, shallowRef } from 'vue'
import { imagePreviewChannel } from '../imagePreviewChannel'
import { useNativeImagePreview } from '../useNativeImagePreview'

const windowApi = vi.hoisted(() => ({ openImagePreview: vi.fn(), closeImagePreview: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@/platform/desktop/desktopApi', () => ({ requireDesktopApi: () => ({ window: windowApi }) }))
vi.mock('naive-ui', () => ({ useMessage: () => ({ error: vi.fn() }) }))
vi.mock('@/i18n/buddyI18n', () => ({ useBuddyI18n: () => ({ t: vi.fn() }) }))
vi.mock('@/theme/desktopTypography', () => ({ desktopTypography: { value: { ui: 'sans-serif', mono: 'monospace' } } }))
vi.mock('@/theme/useDesktopTheme', () => ({ useDesktopTheme: () => ({
  isDark: { value: false },
  resolved: { value: { variables: {} } },
  overrides: { value: {} },
}) }))

it('delegates Windows preview commands to the owner and correlates out-of-order results', async () => {
  const closed = Promise.withResolvers<void>()
  windowApi.openImagePreview.mockReturnValue(closed.promise)
  const scope = effectScope()
  const show = ref(true)
  const current = ref(0)
  const image = { src: 'lexora-attachment://opened-image/first', mimeType: 'image/svg+xml', name: 'diagram.svg' }
  const view = shallowRef<ImagePreviewView>({ image, name: image.name, language: 'zh-CN', id: 'first', count: 2, current: 0, canReference: true, remote: false, unavailable: false })
  const saving = Promise.withResolvers<'cancelled'>()
  const perform = vi.fn().mockReturnValueOnce(saving.promise).mockResolvedValue('success')
  const retry = vi.fn()
  scope.run(() => useNativeImagePreview({ view, perform, retry }, current, show, ref('other')))
  const session = windowApi.openImagePreview.mock.calls[0]![0]
  const child = imagePreviewChannel(session)
  const results: ImagePreviewResponse[] = []
  child.onmessage = ({ data }) => results.push(data)
  const send = (message: ImagePreviewRequest) => child.postMessage(message)
  try {
    send({ type: 'ready' })
    await vi.waitFor(() => expect(results[0]).toMatchObject({ type: 'state', state: { image, current: 0, count: 2 } }))
    send({ type: 'action', id: 1, action: 'save', src: image.src })
    send({ type: 'action', id: 2, action: 'copy', src: image.src })
    await vi.waitFor(() => expect(results[1]).toEqual({ type: 'result', id: 2, result: 'success' }))
    saving.resolve('cancelled')
    await vi.waitFor(() => expect(results[2]).toEqual({ type: 'result', id: 1, result: 'cancelled' }))
    send({ type: 'action', id: 3, action: 'export', src: image.src })
    await vi.waitFor(() => expect(results[3]).toEqual({ type: 'result', id: 3, result: 'success' }))
    send({ type: 'action', id: 4, action: 'reference', src: image.src })
    send({ type: 'select', index: 1 })
    await vi.waitFor(() => expect(current.value).toBe(1))
    expect(perform.mock.calls.map(args => args[0])).toEqual(['save', 'copy', 'export', 'reference'])
    send({ type: 'close' })
    await vi.waitFor(() => expect(show.value).toBe(false))
    await nextTick()
    expect(windowApi.closeImagePreview).toHaveBeenCalledWith(session, 'other')
  }
  finally {
    child.close()
    scope.stop()
    closed.resolve()
  }
})
