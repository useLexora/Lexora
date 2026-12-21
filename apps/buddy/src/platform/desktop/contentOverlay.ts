import { shallowReactive } from 'vue'
import { prepareWindowDocument } from './contentWindowDocument'

const targets = shallowReactive(new Map<Document, HTMLElement>())
const windows = new WeakMap<Document, Promise<HTMLElement>>()
const dismissEvent = 'lexora-overlay-dismiss'

export function contentOverlayTarget(doc: Document) {
  return targets.get(doc)
}

export function listenOverlayDismiss(root: HTMLElement, dismiss: () => void) {
  root.addEventListener(dismissEvent, dismiss)
  return () => root.removeEventListener(dismissEvent, dismiss)
}

async function createOverlay(doc: Document, owner: string) {
  const api = window.lexoraDesktop!.contentWindows
  const ticket = await api.reserveOverlay(owner)
  const host = doc.defaultView
  if (!host || host.closed)
    throw new Error('CONTENT_WINDOW_UNAVAILABLE')
  const child = window.open('about:blank', ticket)
  if (!child)
    throw new Error('CONTENT_WINDOW_UNAVAILABLE')
  const { shell, dispose } = prepareWindowDocument(child, 'Lexora')
  const layer = child.document
  const style = layer.createElement('style')
  style.textContent = 'html, body, #app { background: transparent !important } body::before, body::after, #app::before, #app::after { display: none !important }'
  layer.head.append(style)
  const root = layer.createElement('div')
  root.dataset.contentWindowOverlays = ''
  root.dataset.contentOverlayOwner = owner
  shell.append(root)
  let last = ''
  let frame = 0
  function dismiss() {
    root.dispatchEvent(new Event(dismissEvent))
  }
  const off = api.onOverlayDismiss((name) => {
    if (ticket === name)
      dismiss()
  })
  const schedule = () => {
    frame ||= host.requestAnimationFrame(layout)
  }
  const resize = new ResizeObserver(schedule)
  function layout() {
    frame = 0
    const regions = []
    for (const node of root.querySelectorAll<HTMLElement>('.n-dropdown-menu, .n-popover-shared, [role="menu"]')) {
      const { x, y, width, height } = node.getBoundingClientRect()
      const style = child!.getComputedStyle(node)
      if (!width || !height || style.visibility === 'hidden' || node.closest('[class*="-leave-active"]'))
        continue
      resize.observe(node)
      regions.push({ x, y, width, height, radius: Number.parseFloat(style.borderTopLeftRadius) || 0 })
    }
    const next = JSON.stringify(regions)
    if (next !== last) {
      last = next
      void api.layoutOverlay(ticket, regions).catch(dismiss)
    }
    if (!regions.length)
      resize.disconnect()
    else if (root.getAnimations({ subtree: true }).some(animation => animation.playState === 'running' && animation.effect?.getTiming().iterations !== Infinity))
      schedule()
  }
  const observer = new MutationObserver(schedule)
  observer.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'style'] })
  const cleanup = () => {
    observer.disconnect()
    resize.disconnect()
    off()
    dispose()
    host.cancelAnimationFrame(frame)
    child.removeEventListener('resize', schedule)
    host.removeEventListener('pagehide', cleanup)
    child.removeEventListener('pagehide', cleanup)
    if (targets.get(doc) === root)
      targets.delete(doc)
    windows.delete(doc)
  }
  child.addEventListener('resize', schedule)
  host.addEventListener('pagehide', cleanup)
  child.addEventListener('pagehide', cleanup)
  return root
}

export function attachContentOverlay(doc: Document, owner: string) {
  if (!window.lexoraDesktop?.contentWindows?.reserveOverlay)
    return () => {}
  let active = true
  let opening = windows.get(doc)
  if (!opening) {
    opening = createOverlay(doc, owner)
    windows.set(doc, opening)
  }
  void opening.then((root) => {
    if (active)
      targets.set(doc, root)
  }).catch(() => windows.delete(doc))
  return () => {
    active = false
    targets.delete(doc)
  }
}
