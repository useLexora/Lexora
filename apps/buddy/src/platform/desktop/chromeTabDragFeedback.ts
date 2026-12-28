import type { ContentWindowDragSession, LexoraDesktopApi } from '@buddy-electron/shared/desktopApi'
import type { DropPosition } from '@/workbench/common/workbench'
import { TASK_DRAG_CARD, taskDragCardPosition } from '@buddy-electron/shared/contentWindowDragBadge'
import { createChromeTabDragBadge, dragBadgeIconPath } from './chromeTabDragBadge'
import { prepareWindowDocument } from './contentWindowDocument'
import { createTaskDragSurface } from './taskDragSurface'

interface Dock { left: number, top: number, width: number, height: number }

function setIncomingSlot(strip: HTMLElement, tab: HTMLElement | null, after: boolean): Dock {
  const rect = strip.getBoundingClientRect()
  const list = tab?.parentElement
  const scroller = list?.closest<HTMLElement>('.desktop-task-context-panel__tabs-scroll')
  const scroll = scroller?.getBoundingClientRect()
  if (!tab || !list || !scroller || !scroll) {
    const actions = strip.lastElementChild?.getBoundingClientRect()
    const room = actions && actions.left > rect.left ? actions.left - rect.left : rect.width
    return { left: rect.left + 6, top: rect.top + (rect.height - 32) / 2, width: Math.min(156, Math.max(0, room - 12)), height: 32 }
  }
  const anchor = tab.getBoundingClientRect()
  const first = list.firstElementChild!.getBoundingClientRect()
  const gap = Number.parseFloat(strip.ownerDocument.defaultView!.getComputedStyle(list).columnGap) || 0
  const step = Math.max(1, anchor.width + gap)
  const firstIndex = Math.max(0, Math.floor((scroll.left - first.left) / step))
  const count = Math.max(1, Math.min(list.childElementCount - firstIndex, Math.round(scroll.width / step)))
  const index = Number(tab.dataset.tabIndex) + Number(after)
  const expanded = scroller.scrollLeft === 0 && list.lastElementChild!.getBoundingClientRect().right <= scroll.right + 1
  const right = expanded ? rect.right - 6 : scroll.right
  const incomingStep = expanded
    ? Math.min(step, (right - first.left + gap) / (list.childElementCount + 1))
    : step * count / (count + 1)
  const compression = step - incomingStep
  const width = Math.max(0, incomingStep - gap)
  const left = first.left + firstIndex * step + (index - firstIndex) * incomingStep
  const clippedLeft = Math.max(scroll.left, Math.min(left, right - width))
  strip.style.setProperty('--slot-offset', `${clippedLeft - left}px`)
  strip.style.setProperty('--first-visible-tab', String(firstIndex))
  strip.style.setProperty('--tab-compression', `${compression}px`)
  strip.style.setProperty('--incoming-tab-index', String(index))
  strip.style.setProperty('--incoming-tab-step', `${incomingStep}px`)
  strip.style.setProperty('--slot-overhang', `${Math.max(0, right - scroll.right)}px`)
  strip.dataset.incomingTab = expanded ? 'expanded' : 'scroll'
  return { left: clippedLeft, top: anchor.top, width, height: anchor.height }
}

function dockedFace(doc: Document, title: string, icon: string) {
  const face = doc.createElement('div')
  face.dataset.contentTabGhost = 'tab'
  const ns = 'http://www.w3.org/2000/svg'
  const glyph = doc.createElementNS(ns, 'svg')
  glyph.setAttribute('viewBox', '0 0 16 16')
  const path = doc.createElementNS(ns, 'path')
  path.setAttribute('d', dragBadgeIconPath(icon))
  glyph.append(path)
  const label = doc.createElement('span')
  label.textContent = title
  face.append(glyph, label)
  return face
}

export function createFeedback(title: string, start: MouseEvent, handle: Element, icon: string, task?: { previewElement?: () => HTMLElement | null }) {
  let marker: Element | undefined
  let incoming: HTMLElement | undefined
  let dock: Dock | undefined
  let shell: HTMLElement | undefined
  let canvas: HTMLCanvasElement | null | undefined
  const source = handle.closest('[data-resource-tab]')
  const rect = (source ?? handle).getBoundingClientRect()
  const rail = source?.closest('.desktop-task-context-panel__tabs-scroll')?.getBoundingClientRect()
  let surface: ReturnType<typeof createTaskDragSurface> | undefined
  let desktop: ReturnType<typeof prepareWindowDocument> | undefined
  let disposed = false
  let endCursorPreview: (() => void) | undefined
  let cursorVisible = false
  let captureOrigin: { x: number, y: number } | undefined
  async function followCursor(api: LexoraDesktopApi['contentWindows'], first: MouseEvent, redraw: () => void, nativeSource?: string) {
    const doc = handle.ownerDocument
    const win = doc.defaultView!
    const { width, height } = TASK_DRAG_CARD
    if (win.innerWidth < width || win.innerHeight < height)
      return false
    const at = taskDragCardPosition({ x: first.clientX, y: first.clientY })
    captureOrigin = { x: Math.max(0, Math.min(win.innerWidth - width, at.x)), y: Math.max(0, Math.min(win.innerHeight - height, at.y)) }
    let session: ContentWindowDragSession | null
    try {
      ghost(doc, { x: first.clientX, y: first.clientY })
      await new Promise<void>(resolve => win.requestAnimationFrame(() => win.requestAnimationFrame(() => resolve())))
      session = disposed ? null : await api.beginDragPreview({ ...TASK_DRAG_CARD, captureOrigin, captureSource: nativeSource }, nativeSource ? 'task-native' : 'task-cursor')
    }
    finally {
      captureOrigin = undefined
      redraw()
    }
    if (!session)
      return false
    const { ticket } = session
    const end = () => {
      void api.endDragPreview(ticket).catch(() => {})
    }
    if (disposed) {
      end()
      return false
    }
    endCursorPreview = end
    try {
      cursorVisible = await api.waitForCursorDragPreview(ticket) && !disposed
      if (cursorVisible)
        resetGhost()
      return cursorVisible
    }
    finally {
      if (!cursorVisible && !disposed) {
        endCursorPreview = undefined
        end()
      }
    }
  }
  function mountSurface(target: HTMLElement) {
    surface ??= createTaskDragSurface(handle, title, task?.previewElement)
    surface.mount(target)
  }
  function showDesktop(previewName: string) {
    if (!desktop) {
      const child = window.open('about:blank', previewName)
      if (!child || child.closed)
        return false
      desktop = prepareWindowDocument(child, 'Lexora drag preview')
    }
    mountSurface(desktop.shell)
    resetGhost()
    return true
  }
  function getBadge() {
    if (canvas === undefined)
      canvas = createChromeTabDragBadge(handle, title, icon)
    return canvas
  }
  function resetGhost() {
    shell?.remove()
    shell = undefined
  }
  function mark(el?: Element, edge?: 'after' | 'before' | null, position?: DropPosition) {
    if (el === marker && (marker?.getAttribute('data-content-insert') ?? null) === (edge ?? null)
      && (marker?.getAttribute('data-drop-region') ?? null) === (position ?? null)) {
      return
    }
    marker?.removeAttribute('data-content-insert')
    marker?.removeAttribute('data-content-drop-active')
    marker?.removeAttribute('data-drop-region')
    incoming?.removeAttribute('data-incoming-tab')
    dock = undefined
    marker = el
    incoming = el?.closest<HTMLElement>('[data-content-tab-strip="context"]') ?? undefined
    if (!el)
      return
    if (edge)
      el.setAttribute('data-content-insert', edge)
    else
      el.setAttribute('data-content-drop-active', '')
    if (position)
      el.setAttribute('data-drop-region', position)
    if (incoming)
      dock = setIncomingSlot(incoming, edge ? el as HTMLElement : null, edge === 'after')
  }
  function ghost(doc: Document, point: { x: number, y: number }, scale = 1) {
    if (cursorVisible)
      return
    const local = source && doc === handle.ownerDocument && !marker
    const isTab = !!(dock || local)
    const kind = isTab ? 'tab' : 'floating'
    if (shell?.ownerDocument !== doc || shell.dataset.contentTabGhost !== kind) {
      const previous = shell
      const canvas = !task && !isTab && getBadge()
      if (task) {
        shell = doc.createElement('div')
      }
      else if (canvas) {
        shell = doc.createElement('div')
        shell.append(canvas)
      }
      else {
        shell = dockedFace(doc, title, icon)
      }
      shell.dataset.contentTabGhost = kind
      shell.setAttribute('aria-hidden', 'true')
      shell.inert = true
      ;(doc.getElementById('app') ?? doc.body).append(shell)
      if (task)
        mountSurface(shell)
      previous?.remove()
    }
    let x = point.x - 16
    let y = point.y - 18
    if (task) {
      const position = captureOrigin ?? taskDragCardPosition(point, scale)
      shell.style.transformOrigin = '0 0'
      x = position.x
      y = position.y
    }
    else if (isTab) {
      const width = dock?.width ?? rect.width
      const height = dock?.height ?? rect.height
      const grab = Math.max(0, Math.min(rect.width, start.clientX - rect.left))
      x = dock?.left ?? (rail ? Math.max(rail.left, Math.min(point.x - grab, rail.right - width)) : point.x - grab)
      y = dock?.top ?? rect.top
      shell.style.width = `${width}px`
      shell.style.height = `${height}px`
    }
    shell.style.transform = `translate3d(${x}px, ${y}px, 0)${task && scale !== 1 ? ` scale(${scale})` : ''}`
  }
  function titleGhost(doc: Document, point: { x: number, y: number }) {
    if (cursorVisible)
      return
    if (shell?.ownerDocument !== doc || shell.dataset.contentTabGhost !== 'task-title') {
      const previous = shell
      shell = doc.createElement('div')
      shell.dataset.contentTabGhost = 'task-title'
      shell.setAttribute('aria-hidden', 'true')
      shell.inert = true
      const label = doc.createElement('span')
      label.textContent = title
      shell.append(label)
      ;(doc.getElementById('app') ?? doc.body).append(shell)
      previous?.remove()
    }
    shell.style.transform = `translate3d(${point.x - 16}px, ${point.y - 16}px, 0)`
  }
  function dispose() {
    disposed = true
    endCursorPreview?.()
    mark()
    surface?.dispose()
    desktop?.dispose()
    resetGhost()
  }
  return { ghost, titleGhost, mark, resetGhost, dispose, showDesktop, followCursor }
}
