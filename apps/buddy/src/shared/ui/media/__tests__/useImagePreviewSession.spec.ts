import type { OpenedImage } from '@buddy-electron/shared/imagePreview'
import { imagePreviewItem } from '@buddy-shared/files/imagePreview'
import { expect, it, vi } from 'vitest'
import { effectScope, ref } from 'vue'
import { useImagePreviewSession } from '../useImagePreviewSession'

const api = vi.hoisted(() => ({ open: vi.fn(), save: vi.fn(), release: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@/platform/desktop/desktopApi', () => ({ requireDesktopApi: () => ({ imagePreview: api }) }))

it('distinguishes resources with duplicate URLs, rejects stale window actions and releases on close', async () => {
  const src = 'lexora-attachment://preview/photo'
  const items = ['a', 'b'].map(id => imagePreviewItem(src, { id })!)
  const referenceImage = vi.fn().mockResolvedValue(true)
  const slow = Promise.withResolvers<OpenedImage>()
  const photo = { name: 'photo.gif', mimeType: 'image/gif' }
  api.open.mockReturnValueOnce(slow.promise).mockResolvedValueOnce({ ...photo, src: 'current', token: 'second' })
  const scope = effectScope()
  const current = ref(0)
  const show = ref(true)
  const { view, perform } = scope.run(() => useImagePreviewSession({ items, referenceImage, language: 'zh-CN' }, current, show))!
  current.value = 1
  slow.resolve({ ...photo, src: 'stale', token: 'first' })
  await vi.waitFor(() => expect(view.value.image?.src).toBe('current'))
  expect(view.value.id).toBe('b')
  expect(view.value.image).not.toHaveProperty('token')
  expect(await perform('save', 'stale')).toBe('failed')
  expect(api.save).not.toHaveBeenCalled()
  api.save.mockResolvedValueOnce('cancelled').mockRejectedValueOnce(new Error('Disk full'))
  expect(await perform('save', 'current')).toBe('cancelled')
  expect(await perform('save', 'current')).toBe('failed')
  expect(await perform('reference', 'current')).toBe('success')
  expect(referenceImage).toHaveBeenCalledWith(1)
  show.value = false
  expect(api.release).toHaveBeenCalledTimes(2)
  expect(await perform('reference', 'current')).toBe('failed')
  scope.stop()
})
