import type { Ref } from 'vue'
import type { ImagePreviewProps, ImagePreviewRequest, ImagePreviewResponse, ImagePreviewSnapshot } from './imagePreviewChannel'
import { useMessage } from 'naive-ui'
import { computed, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { requireDesktopApi } from '@/platform/desktop/desktopApi'
import { desktopTypography } from '@/theme/desktopTypography'
import { useDesktopTheme } from '@/theme/useDesktopTheme'
import { imagePreviewChannel } from './imagePreviewChannel'
import { copyPreviewSource } from './useImagePreviewActions'

export function useNativeImagePreview(props: ImagePreviewProps, current: Ref<number>, show: Ref<boolean>) {
  const windowApi = requireDesktopApi().window
  const theme = useDesktopTheme()
  const message = useMessage()
  const { t } = useBuddyI18n(() => props.language)
  const state = computed<ImagePreviewSnapshot>(() => ({
    language: props.language,
    sources: [...props.sources],
    names: props.names ? [...props.names] : undefined,
    current: current.value,
    referenced: props.referenced,
    clickToInspect: props.clickToInspect,
    canReference: !!props.referenceImage,
    dark: theme.isDark.value,
    variables: { ...theme.resolved.value.variables, '--buddy-font-ui': desktopTypography.value.ui, '--buddy-font-mono': desktopTypography.value.mono },
    themeOverrides: theme.overrides.value,
  }))

  watch(() => show.value && props.sources.length > 0, (visible, _, onCleanup) => {
    if (!visible)
      return
    const session = crypto.randomUUID()
    const channel = imagePreviewChannel(session)
    const trigger = document.activeElement
    let disposed = false
    let closed = false
    let ready = false
    let copying: AbortController | undefined
    const send = (response: ImagePreviewResponse) => {
      if (!disposed)
        channel.postMessage(response)
    }
    const publish = () => {
      if (ready)
        send({ type: 'state', state: state.value })
    }
    const stop = watch(state, publish)
    const stopCopy = watch(() => props.sources[current.value], () => copying?.abort(), { flush: 'sync' })

    channel.onmessage = async ({ data }: MessageEvent<ImagePreviewRequest>) => {
      if (data.type === 'ready') {
        ready = true
        publish()
      }
      else if (data.type === 'close') {
        show.value = false
      }
      else if (data.type === 'select') {
        if (Number.isInteger(data.index) && data.index >= 0 && data.index < props.sources.length)
          current.value = data.index
      }
      else if (data.type === 'action') {
        let ok = false
        try {
          const src = props.sources[data.index]
          if (data.index === current.value && src && src === data.src) {
            if (data.action === 'copy' && !copying) {
              copying = new AbortController()
              try {
                await copyPreviewSource(src, copying.signal)
                ok = true
              }
              finally { copying = undefined }
            }
            else if (data.action === 'reference') {
              ok = await props.referenceImage?.(data.index) ?? false
            }
          }
        }
        catch { ok = false }
        send({ type: 'result', id: data.id, ok })
      }
    }

    onCleanup(() => {
      disposed = true
      copying?.abort()
      stopCopy()
      stop()
      channel.close()
      if (!closed)
        void windowApi.closeImagePreview(session)
    })
    void windowApi.openImagePreview(session).catch(() => {
      if (!disposed)
        message.error(t('desktop.imagePreview.openFailed'))
    }).finally(() => {
      closed = true
      if (!disposed)
        show.value = false
      if (trigger instanceof HTMLElement && trigger.isConnected && (document.activeElement === trigger || document.activeElement === document.body))
        trigger.focus({ preventScroll: true })
    })
  }, { immediate: true })
}
