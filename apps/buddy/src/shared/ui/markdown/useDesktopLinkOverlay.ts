import type { Ref } from 'vue'
import type { FileLinkMenuAction } from './fileLinkMenu'
import { shallowRef, watch } from 'vue'
import { isWebLinkUrl } from './fileLinkMenu'

interface LinkMenu {
  x: number
  y: number
  actions: readonly FileLinkMenuAction[]
}

interface LinkPreview {
  anchor: HTMLAnchorElement
  origin: string
  path: string
}

const activeOverlays = new WeakMap<Document, { kind: 'preview' | 'menu', dismiss: () => void }>()

export function linkAnchor(event: Event) {
  const anchor = (event.target as Element | null)?.closest?.<HTMLAnchorElement>('a')
  return anchor && (event.currentTarget as HTMLElement).contains(anchor) ? anchor : null
}

export function useDesktopLinkOverlay(ownerDocument: Readonly<Ref<Document>>) {
  const menu = shallowRef<LinkMenu | null>(null)
  const preview = shallowRef<LinkPreview | null>(null)

  function dismiss() {
    preview.value = null
    menu.value = null
  }

  function showPreview(event: MouseEvent | FocusEvent) {
    const anchor = linkAnchor(event)
    const href = anchor?.getAttribute('href')?.trim()
    if (!anchor || !href || !isWebLinkUrl(href))
      return
    // Markstream 的 chat 模式会给链接补上原生 title。
    anchor.removeAttribute('title')
    if (preview.value?.anchor === anchor || activeOverlays.get(ownerDocument.value)?.kind === 'menu')
      return
    const url = URL.parse(href)
    if (!url)
      return
    const path = `${url.pathname}${url.search}${url.hash}`.replace(/\p{Bidi_Control}/gu, '')
    preview.value = { anchor, origin: url.origin, path: path.length > 512 ? `${path.slice(0, 512)}…` : path }
  }

  function hidePreview(event: MouseEvent | FocusEvent) {
    const anchor = preview.value?.anchor
    if (anchor && anchor === linkAnchor(event) && (event.relatedTarget as Element | null)?.closest?.('a') !== anchor)
      preview.value = null
  }

  watch(() => menu.value ? 'menu' : preview.value ? 'preview' : null, (kind, _, onCleanup) => {
    if (!kind)
      return
    if (kind === 'menu')
      preview.value = null
    const doc = ownerDocument.value
    activeOverlays.get(doc)?.dismiss()
    activeOverlays.set(doc, { kind, dismiss })
    const view = doc.defaultView ?? window
    const events = new view.AbortController()
    const capture = { capture: true, signal: events.signal }
    onCleanup(() => {
      events.abort()
      activeOverlays.delete(doc)
    })
    view.addEventListener('blur', dismiss, { signal: events.signal })
    doc.addEventListener('contextmenu', dismiss, capture)
    doc.addEventListener('pointerdown', () => {
      if (!menu.value?.actions.length)
        dismiss()
    }, capture)
    doc.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' || event.key === 'Tab' || event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
        if (event.key === 'Escape' && menu.value)
          event.preventDefault()
        dismiss()
      }
    }, capture)
  }, { flush: 'sync' })

  return { menu, preview, showPreview, hidePreview, dismiss }
}
