import type { Ref } from 'vue'
import { computed, nextTick, shallowRef, watch } from 'vue'

export function useContentWindowModal(show: () => boolean, cancel: () => void, overlayTarget: Readonly<Ref<HTMLElement | undefined>>) {
  const host = shallowRef<HTMLDialogElement>()
  watch(overlayTarget, (overlay, _, cleanup) => {
    if (!overlay)
      return
    const dialog = overlay.ownerDocument.createElement('dialog')
    dialog.className = 'fixed inset-0 m-0 p-0 border-0 w-full h-full max-w-none max-h-none bg-transparent text-inherit backdrop:bg-transparent'
    dialog.addEventListener('cancel', (event) => {
      event.preventDefault()
      cancel()
    })
    overlay.append(dialog)
    host.value = dialog
    cleanup(() => {
      if (dialog.open)
        dialog.close()
      dialog.remove()
      host.value = undefined
    })
  }, { immediate: true, flush: 'sync' })
  watch([host, show], async ([dialog, visible]) => {
    if (!dialog)
      return
    await nextTick()
    if (dialog !== host.value || visible !== show())
      return
    if (visible && !dialog.open)
      dialog.showModal()
    else if (!visible && dialog.open)
      dialog.close()
  }, { immediate: true, flush: 'post' })
  return computed(() => host.value ? { to: host.value, trapFocus: false, blockScroll: false } : {})
}
