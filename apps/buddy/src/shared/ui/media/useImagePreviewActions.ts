import { CLIPBOARD_IMAGE_MAX_BYTES, CLIPBOARD_IMAGE_MAX_PIXELS } from '@buddy-electron/shared/desktopClipboard'
import { onScopeDispose, shallowRef, watch } from 'vue'
import { requireDesktopApi } from '@/platform/desktop/desktopApi'

async function readPreviewBlob(src: string, signal: AbortSignal) {
  const response = await fetch(src, { signal, cache: 'no-store' })
  if (!response.ok)
    throw new Error('Image resource is unavailable')
  const blob = await response.blob()
  signal.throwIfAborted()
  return blob
}

export function isRemoteImage(src: string) {
  return /^https:\/\//i.test(src)
}

async function previewBitmap(src: string, signal: AbortSignal) {
  if (isRemoteImage(src)) {
    // Keep network access under img-src and require the site's CORS permission.
    const image = new Image()
    image.crossOrigin = 'anonymous'
    image.referrerPolicy = 'no-referrer'
    const cancel = () => image.removeAttribute('src')
    signal.throwIfAborted()
    signal.addEventListener('abort', cancel, { once: true })
    try {
      image.src = src
      await image.decode()
      signal.throwIfAborted()
      if (image.naturalWidth * image.naturalHeight > CLIPBOARD_IMAGE_MAX_PIXELS)
        throw new Error('Image is too large to copy')
      return await createImageBitmap(image)
    }
    finally {
      signal.removeEventListener('abort', cancel)
    }
  }
  const blob = await readPreviewBlob(src, signal)
  if (blob.size > CLIPBOARD_IMAGE_MAX_BYTES)
    throw new Error('Image is too large to copy')
  return createImageBitmap(blob)
}

async function previewPng(src: string, signal: AbortSignal) {
  const bitmap = await previewBitmap(src, signal)
  try {
    signal.throwIfAborted()
    if (bitmap.width * bitmap.height > CLIPBOARD_IMAGE_MAX_PIXELS)
      throw new Error('Image is too large to copy')
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
    const context = canvas.getContext('2d')
    if (!context)
      throw new Error('Image conversion is unavailable')
    context.drawImage(bitmap, 0, 0)
    const png = await canvas.convertToBlob({ type: 'image/png' })
    if (png.size > CLIPBOARD_IMAGE_MAX_BYTES)
      throw new Error('Image is too large to copy')
    signal.throwIfAborted()
    return png
  }
  finally {
    bitmap.close()
  }
}

export async function copyPreviewSource(src: string, signal: AbortSignal) {
  const png = await previewPng(src, signal)
  const bytes = new Uint8Array(await png.arrayBuffer())
  signal.throwIfAborted()
  await requireDesktopApi().clipboard.writeImage(bytes)
}

export function useImagePreviewActions(source: () => string, name: () => string, copySource = copyPreviewSource) {
  const busy = shallowRef(false)
  const feedback = shallowRef<'desktop.imagePreview.copied' | 'desktop.imagePreview.copyFailed' | 'desktop.imagePreview.remoteFailed' | 'desktop.imagePreview.saveFailed' | 'desktop.imagePreview.referenced' | 'desktop.imagePreview.referenceFailed' | null>(null)
  let request: AbortController | null = null
  const downloads = new Map<string, ReturnType<typeof setTimeout>>()

  function cancel() {
    request?.abort()
    request = null
    busy.value = false
    feedback.value = null
  }

  async function run(action: 'copy' | 'save') {
    if (busy.value || !source())
      return
    const controller = new AbortController()
    request = controller
    busy.value = true
    feedback.value = null
    const src = source()
    const filename = name()
    try {
      if (action === 'copy') {
        await copySource(src, controller.signal)
        if (!controller.signal.aborted)
          feedback.value = 'desktop.imagePreview.copied'
      }
      else {
        const remote = isRemoteImage(src)
        const blob = await (remote ? previewPng : readPreviewBlob)(src, controller.signal)
        controller.signal.throwIfAborted()
        const url = URL.createObjectURL(blob)
        const link = document.createElement('a')
        link.href = url
        link.download = remote ? `${filename.replace(/\.[^./\\]+$/, '') || 'image'}.png` : filename
        link.click()
        downloads.set(url, setTimeout(() => {
          URL.revokeObjectURL(url)
          downloads.delete(url)
        }, 30_000))
      }
    }
    catch {
      if (!controller.signal.aborted) {
        feedback.value = isRemoteImage(src)
          ? 'desktop.imagePreview.remoteFailed'
          : action === 'copy' ? 'desktop.imagePreview.copyFailed' : 'desktop.imagePreview.saveFailed'
      }
    }
    finally {
      if (request === controller) {
        request = null
        busy.value = false
      }
    }
  }

  watch(source, cancel, { flush: 'sync' })
  onScopeDispose(() => {
    cancel()
    for (const [url, timer] of downloads) {
      clearTimeout(timer)
      URL.revokeObjectURL(url)
    }
    downloads.clear()
  })

  return { busy, feedback, copy: () => run('copy'), save: () => run('save') }
}
