import type { Ref } from 'vue'
import { useId, watch, watchEffect } from 'vue'
import { useContentWindowScope } from './useContentWindowScope'

export function useContentWindowPopup(show: Readonly<Ref<boolean>>, dismiss: () => void, onEscape?: (event: KeyboardEvent) => void) {
  const { overlayTarget, ownerDocument } = useContentWindowScope()
  const marker = { 'data-content-popup': useId() }
  watch(overlayTarget, dismiss)
  watchEffect((cleanup) => {
    if (!overlayTarget.value || !show.value)
      return
    const doc = ownerDocument.value
    const pointerdown = (event: PointerEvent) => {
      if (!event.composedPath().some(node => (node as Element).getAttribute?.('data-content-popup') === marker['data-content-popup']))
        dismiss()
    }
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        dismiss()
        onEscape?.(event)
      }
    }
    doc.addEventListener('pointerdown', pointerdown, true)
    doc.addEventListener('keydown', keydown)
    doc.defaultView?.addEventListener('resize', dismiss)
    cleanup(() => {
      doc.removeEventListener('pointerdown', pointerdown, true)
      doc.removeEventListener('keydown', keydown)
      doc.defaultView?.removeEventListener('resize', dismiss)
    })
  })
  return { overlayTarget, marker }
}
