import type { Ref } from 'vue'
import { computed, shallowRef, useId, watch, watchEffect } from 'vue'
import { contentOverlayTarget, listenOverlayDismiss } from './contentOverlay'
import { useContentWindowScope } from './useContentWindowScope'

export function useContentWindowPopup(show: Readonly<Ref<boolean>>, dismiss: () => void, onEscape?: (event: KeyboardEvent) => void, overBrowser = false) {
  const scope = useContentWindowScope()
  const { ownerDocument } = scope
  const layer = computed(() => overBrowser ? contentOverlayTarget(ownerDocument.value) : undefined)
  const destination = shallowRef<HTMLElement>()
  const overlayTarget = computed(() => destination.value ?? scope.overlayTarget.value)
  // Keep a leaving menu in the document where it opened.
  watch([show, layer], ([visible, root]) => {
    if (visible)
      destination.value = root
  }, { immediate: true })
  const marker = { 'data-content-popup': useId() }
  watch(scope.overlayTarget, dismiss)
  watch(layer, (root) => {
    if (!root)
      dismiss()
  })
  watchEffect((cleanup) => {
    if (!overlayTarget.value || !show.value)
      return
    const doc = ownerDocument.value
    const root = layer.value
    const popupDoc = root?.ownerDocument
    const pointerdown = (event: PointerEvent) => {
      if (!event.composedPath().some(node => (node as Element).getAttribute?.('data-content-popup') === marker['data-content-popup']))
        dismiss()
    }
    const keydown = (event: KeyboardEvent) => {
      if (event.isComposing || event.defaultPrevented)
        return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        dismiss()
        onEscape?.(event)
      }
      else if (root && event.currentTarget !== document && !event.altKey && !event.metaKey && !event.ctrlKey
        && root.querySelector('.n-dropdown-menu')
        && ['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Enter'].includes(event.key)
        && !(event.target as Element).closest?.('button:not([data-content-popup]), input, textarea, [contenteditable]')) {
        // Naive UI listens on the Vue application's document, even for teleported menus.
        const key = new KeyboardEvent('keydown', { key: event.key, bubbles: true, cancelable: true })
        if (!document.dispatchEvent(key))
          event.preventDefault()
      }
    }
    if (root)
      cleanup(listenOverlayDismiss(root, dismiss))
    for (const target of [doc, popupDoc]) {
      if (!target?.defaultView)
        continue
      const events = new target.defaultView.AbortController()
      const { signal } = events
      cleanup(() => events.abort())
      target.addEventListener('pointerdown', pointerdown, { capture: true, signal })
      target.addEventListener('keydown', keydown, { signal })
      if (!root)
        target.defaultView.addEventListener('resize', dismiss, { signal })
      // Showing a native view synthesizes mouseenter under a stationary pointer.
      if (target === popupDoc && doc.activeElement?.matches(':focus-visible')) {
        const ignoreInitialHover = (event: MouseEvent) => {
          if ((event.target as Element).matches?.('[role="menuitem"]'))
            event.stopPropagation()
        }
        target.addEventListener('mouseenter', ignoreInitialHover, { signal, capture: true })
        target.addEventListener('mousemove', () => target.removeEventListener('mouseenter', ignoreInitialHover, true), { signal, capture: true, once: true })
      }
    }
  })
  return { overlayTarget, marker }
}
