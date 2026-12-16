import type { Ref } from 'vue'
import type { ImagePreviewRequest, ImagePreviewResponse, ImagePreviewSnapshot, ImagePreviewView, PerformAction } from './imagePreviewChannel'
import { useMessage } from 'naive-ui'
import { computed, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { requireDesktopApi } from '@/platform/desktop/desktopApi'
import { desktopTypography } from '@/theme/desktopTypography'
import { useDesktopTheme } from '@/theme/useDesktopTheme'
import { imagePreviewChannel } from './imagePreviewChannel'

export function useNativeImagePreview(view: Readonly<Ref<ImagePreviewView>>, perform: PerformAction, current: Ref<number>, show: Ref<boolean>) {
  const windowApi = requireDesktopApi().window
  const theme = useDesktopTheme()
  const message = useMessage()
  const { t } = useBuddyI18n(() => view.value.language)
  const state = computed<ImagePreviewSnapshot>(() => ({
    ...view.value,
    dark: theme.isDark.value,
    variables: { ...theme.resolved.value.variables, '--buddy-font-ui': desktopTypography.value.ui, '--buddy-font-mono': desktopTypography.value.mono },
    themeOverrides: theme.overrides.value,
  }))

  watch(() => show.value && view.value.count > 0, (visible, _, onCleanup) => {
    if (!visible)
      return
    const session = crypto.randomUUID()
    const channel = imagePreviewChannel(session)
    const trigger = document.activeElement
    let disposed = false
    let closed = false
    let ready = false
    const send = (response: ImagePreviewResponse) => {
      if (!disposed)
        channel.postMessage(response)
    }
    const publish = () => {
      if (ready)
        send({ type: 'state', state: state.value })
    }
    const stop = watch(state, publish)

    channel.onmessage = async ({ data }: MessageEvent<ImagePreviewRequest>) => {
      if (data.type === 'ready') {
        ready = true
        publish()
      }
      else if (data.type === 'close') {
        show.value = false
      }
      else if (data.type === 'select') {
        if (Number.isInteger(data.index) && data.index >= 0 && data.index < view.value.count)
          current.value = data.index
      }
      else if (data.type === 'action') {
        const result = await perform(data.action, data.src)
        send({ type: 'result', id: data.id, result })
      }
    }

    onCleanup(() => {
      disposed = true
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
