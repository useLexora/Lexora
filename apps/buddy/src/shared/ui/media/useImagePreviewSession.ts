import type { OpenedImage } from '@buddy-electron/shared/imagePreview'
import type { Ref } from 'vue'
import type { ImagePreviewProps, ImagePreviewView, PerformAction } from './imagePreviewChannel'
import { canExportPreviewPng } from '@buddy-electron/shared/imagePreview'
import { computed, shallowRef, watch } from 'vue'
import { requireDesktopApi } from '@/platform/desktop/desktopApi'
import { copyPreviewSource, previewPng } from './useImagePreviewActions'

async function readSnapshot(image: OpenedImage, signal: AbortSignal) {
  const response = await fetch(image.src, { signal })
  if (!response.ok)
    throw new Error('Image preview expired')
  const blob = await response.blob()
  signal.throwIfAborted()
  return new File([blob], image.name, { type: image.mimeType })
}

export function useImagePreviewSession(props: ImagePreviewProps, current: Ref<number>, show: Ref<boolean>, windowName?: Readonly<Ref<string | undefined>>) {
  const index = computed(() => Math.max(0, Math.min(current.value, props.items.length - 1)))
  const selected = computed(() => show.value ? props.items[index.value] : undefined)
  const opened = shallowRef<OpenedImage>()
  const unavailable = shallowRef(false)
  const attempt = shallowRef(0)
  let pending: AbortController | undefined

  watch([() => selected.value?.id, () => selected.value?.src, attempt], async ([, src], _, onCleanup) => {
    opened.value = undefined
    unavailable.value = false
    if (!src)
      return
    const api = requireDesktopApi().imagePreview
    const token = crypto.randomUUID()
    let active = true
    onCleanup(() => {
      active = false
      pending?.abort()
      pending = undefined
      void api.release(token).catch(() => {})
    })
    try {
      const image = await api.open(token, src, selected.value?.name, windowName?.value)
      if (active)
        opened.value = image
    }
    catch {
      if (active)
        unavailable.value = true
    }
  }, { immediate: true, flush: 'sync' })

  const view = computed<ImagePreviewView>(() => {
    const image = opened.value
    return {
      current: index.value,
      count: props.items.length,
      id: selected.value?.id ?? '',
      alt: selected.value?.alt,
      name: image?.name ?? selected.value?.name ?? '',
      image: image && { src: image.src, name: image.name, mimeType: image.mimeType },
      remote: selected.value?.origin === 'remote',
      unavailable: unavailable.value,
      language: props.language,
      clickToInspect: props.clickToInspect,
      canReference: !!props.referenceImage,
      referenced: props.referenced,
    }
  })

  const perform: PerformAction = async (action, src) => {
    const image = opened.value
    if (pending || !image || image.src !== src || !show.value)
      return 'failed'
    const controller = new AbortController()
    pending = controller
    try {
      switch (action) {
        case 'reference':
          return !props.referenced && await props.referenceImage?.(index.value, () => readSnapshot(image, controller.signal)) ? 'success' : 'failed'
        case 'copy':
          await copyPreviewSource(src, controller.signal)
          return 'success'
        case 'save':
        case 'export': {
          if (action === 'export' && !canExportPreviewPng(image))
            return 'failed'
          const png = action === 'export' ? await previewPng(src, controller.signal) : undefined
          controller.signal.throwIfAborted()
          return await requireDesktopApi().imagePreview.save(image.token, png) === 'saved' ? 'success' : 'cancelled'
        }
        default:
          return 'failed'
      }
    }
    catch {
      return controller.signal.aborted ? 'cancelled' : 'failed'
    }
    finally {
      if (pending === controller)
        pending = undefined
    }
  }
  function retry() {
    attempt.value++
  }
  return { view, perform, retry }
}
