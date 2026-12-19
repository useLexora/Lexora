import type { ImagePreviewAction, PerformAction } from './imagePreviewChannel'
import { CLIPBOARD_IMAGE_MAX_BYTES, CLIPBOARD_IMAGE_MAX_PIXELS } from '@buddy-electron/shared/desktopClipboard'
import { computed, shallowRef, watch } from 'vue'
import { requireDesktopApi } from '@/platform/desktop/desktopApi'

export async function previewPng(src: string, signal: AbortSignal) {
  if (!src.startsWith('lexora-attachment://opened-image/'))
    throw new Error('Expected an opened preview')
  signal.throwIfAborted()
  const image = new Image()
  image.crossOrigin = 'anonymous'
  image.src = src
  await image.decode()
  signal.throwIfAborted()
  const { naturalWidth: width, naturalHeight: height } = image
  if (width * height > CLIPBOARD_IMAGE_MAX_PIXELS)
    throw new Error('Image is too large to copy')
  const canvas = new OffscreenCanvas(width, height)
  const context = canvas.getContext('2d')
  if (!context)
    throw new Error('Image conversion is unavailable')
  context.drawImage(image, 0, 0, width, height)
  const png = await canvas.convertToBlob({ type: 'image/png' })
  if (png.size > CLIPBOARD_IMAGE_MAX_BYTES)
    throw new Error('Image is too large to copy')
  signal.throwIfAborted()
  return png
}

export async function copyPreviewSource(src: string, signal: AbortSignal) {
  const png = await previewPng(src, signal)
  const bytes = new Uint8Array(await png.arrayBuffer())
  signal.throwIfAborted()
  await requireDesktopApi().clipboard.writeImage(bytes)
}

const messages = {
  copy: { success: 'desktop.imagePreview.copied', failed: 'desktop.imagePreview.copyFailed' },
  export: { success: 'desktop.imagePreview.exported', failed: 'desktop.imagePreview.exportFailed' },
  save: { success: 'desktop.imagePreview.saved', failed: 'desktop.imagePreview.saveFailed' },
  reference: { success: 'desktop.imagePreview.referenced', failed: 'desktop.imagePreview.referenceFailed' },
} as const

export function useImagePreviewActions(source: () => string, perform: PerformAction) {
  const action = shallowRef<ImagePreviewAction>()
  const busy = computed(() => !!action.value)
  const feedback = shallowRef<(typeof messages)[ImagePreviewAction]['success' | 'failed']>()

  watch(source, () => {
    action.value = undefined
    feedback.value = undefined
  }, { flush: 'sync' })

  async function run(kind: ImagePreviewAction) {
    const src = source()
    if (busy.value || !src)
      return false
    action.value = kind
    feedback.value = undefined
    const result = await perform(kind, src)
    if (source() !== src)
      return false
    action.value = undefined
    if (result !== 'cancelled')
      feedback.value = messages[kind][result]
    return result === 'success'
  }

  return { busy, action, feedback, run }
}
