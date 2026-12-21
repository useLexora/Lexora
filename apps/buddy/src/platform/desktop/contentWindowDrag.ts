import type { ContentDragOrigin, ContentDragWindow, ContentDrop, ContentDragSource as Source } from './contentWindowDrop'
import { TASK_DRAG_CARD } from '@buddy-electron/shared/contentWindowDragBadge'
import { shallowRef } from 'vue'
import { createFeedback } from './chromeTabDragFeedback'
import { commitContentDrop, contentDragOrigin, isContentDrop, previewContentDrop, resolveContentDrop, sameContentDrop } from './contentWindowDrop'
import { createTaskDragSurface, dimTaskDragSource } from './taskDragSurface'

export { vContentWindowDrop } from './contentWindowDragZones'
interface Point { x: number, y: number }
interface Session extends ContentDragOrigin {
  type: 'pointer' | 'native'
  pointerId?: number
  token?: string
  enteredHosts: Set<Window>
  leftAllWindows: boolean
  dropped: boolean
  escaped: boolean
}

const mime = 'application/x-lexora-content-window'

function syncClonedControls(original: HTMLElement, clone: HTMLElement) {
  const origInputs = original.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea')
  const cloneInputs = clone.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea')
  origInputs.forEach((input, index) => {
    const copy = cloneInputs[index]
    if (!copy)
      return
    copy.value = input.value
    if (input instanceof HTMLInputElement && copy instanceof HTMLInputElement && (input.type === 'checkbox' || input.type === 'radio'))
      copy.checked = input.checked
  })
  const origCanvases = original.querySelectorAll<HTMLCanvasElement>('canvas')
  const cloneCanvases = clone.querySelectorAll<HTMLCanvasElement>('canvas')
  origCanvases.forEach((canvas, index) => {
    const copy = cloneCanvases[index]
    if (!copy || !canvas.width || !canvas.height)
      return
    copy.width = canvas.width
    copy.height = canvas.height
    copy.getContext('2d')?.drawImage(canvas, 0, 0)
  })
  for (const overlay of clone.querySelectorAll('[data-drop-position], [data-testid="content-window-titlebar"]'))
    overlay.remove()
}

function syncClonedScroll(original: HTMLElement, clone: HTMLElement) {
  const origElements = original.querySelectorAll<HTMLElement>('*')
  const cloneElements = clone.querySelectorAll<HTMLElement>('*')
  origElements.forEach((el, index) => {
    if (el.scrollTop || el.scrollLeft) {
      const copy = cloneElements[index]
      if (copy) {
        copy.scrollTop = el.scrollTop
        copy.scrollLeft = el.scrollLeft
      }
    }
  })
}

function createRealPreviewCard(doc: Document, source: Source, bgCanvas: string, bgSurface: string, border: string, textStrong: string, textMuted: string, accent: string) {
  const isDark = doc.documentElement.dataset.buddyTheme === 'dark'
  const target = source.previewElement?.() ?? null
  const rect = target?.getBoundingClientRect()
  if (target && rect && rect.width >= 120 && rect.height >= 120) {
    const cardWidth = Math.min(248, Math.max(204, Math.round(rect.width * 0.28)))
    const scale = cardWidth / rect.width
    const cardHeight = Math.min(158, Math.max(128, Math.round(rect.height * scale)))
    const card = doc.createElement('div')
    card.className = isDark ? 'buddy-app is-dark' : 'buddy-app'
    card.style.cssText = [
      'position:fixed',
      'left:-9999px',
      'top:0',
      `width:${cardWidth}px`,
      `height:${cardHeight}px`,
      'border-radius:10px',
      `border:1.5px solid ${accent}`,
      `background:${bgCanvas}`,
      'box-shadow:0 12px 28px rgba(0,0,0,0.24)',
      'overflow:hidden',
      'pointer-events:none',
      'z-index:-1',
    ].join(';')
    const stage = doc.createElement('div')
    stage.style.cssText = [
      `width:${Math.round(rect.width)}px`,
      `height:${Math.round(rect.height)}px`,
      `transform:scale(${scale})`,
      'transform-origin:top left',
      'pointer-events:none',
      'display:flex',
      'flex-direction:column',
      'overflow:hidden',
    ].join(';')
    const cloned = target.ownerDocument === doc
      ? target.cloneNode(true) as HTMLElement
      : doc.importNode(target, true) as HTMLElement
    syncClonedControls(target, cloned)
    cloned.style.width = '100%'
    cloned.style.height = '100%'
    cloned.style.margin = '0'
    stage.append(cloned)
    card.append(stage)
    return {
      card,
      grabX: Math.round(cardWidth * 0.25),
      grabY: 22,
      afterMount: () => syncClonedScroll(target, cloned),
    }
  }

  const card = doc.createElement('div')
  card.className = isDark ? 'buddy-app is-dark' : 'buddy-app'
  card.style.cssText = [
    'position:fixed',
    'left:-9999px',
    'top:0',
    'min-width:200px',
    'max-width:300px',
    'border-radius:10px',
    `border:1px solid ${border}`,
    `background:${bgSurface}`,
    'box-shadow:0 12px 28px rgba(0,0,0,0.2)',
    'padding:10px 14px',
    'display:flex',
    'flex-direction:column',
    'gap:4px',
    'font-family:var(--buddy-font-ui,system-ui,-apple-system,sans-serif)',
    'pointer-events:none',
    'z-index:-1',
  ].join(';')
  const row = doc.createElement('div')
  row.style.cssText = `display:flex;align-items:center;gap:8px;color:${textStrong};font-size:13px;font-weight:600;`
  const dot = doc.createElement('span')
  dot.style.cssText = `width:8px;height:8px;border-radius:999px;flex:none;background:${accent};`
  const label = doc.createElement('span')
  label.textContent = source.title ?? ''
  label.style.cssText = 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;flex:1;'
  row.append(dot, label)
  card.append(row)
  if (source.subtitle) {
    const sub = doc.createElement('div')
    sub.textContent = source.subtitle
    sub.style.cssText = `color:${textMuted};font-size:11px;padding-left:16px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;`
    card.append(sub)
  }
  return { card, grabX: 28, grabY: 18 }
}

function attachNativeDragImage(handle: Element, data: DataTransfer, source: Source) {
  const doc = handle.ownerDocument
  if (typeof data.setDragImage !== 'function' || !doc.body)
    return
  if (source.kind === 'task') {
    const surface = createTaskDragSurface(handle, source.title ?? '', source.previewElement)
    Object.assign(surface.root.style, { position: 'fixed', left: '0', top: '0', zIndex: '-1' })
    surface.mount(doc.getElementById('app') ?? doc.body)
    try {
      data.setDragImage(surface.root, TASK_DRAG_CARD.grabX, TASK_DRAG_CARD.grabY)
      // Chromium includes clipped descendants in the drag bitmap after the transcript scrolls into place.
      queueMicrotask(() => {
        const rect = surface.root.getBoundingClientRect()
        let left = rect.left
        let top = rect.top
        for (const child of surface.root.querySelectorAll('*')) {
          const bounds = child.getBoundingClientRect()
          if (bounds.width && bounds.height) {
            left = Math.min(left, bounds.left)
            top = Math.min(top, bounds.top)
          }
        }
        if (left < rect.left || top < rect.top)
          data.setDragImage(surface.root, TASK_DRAG_CARD.grabX + Math.round(rect.left - left), TASK_DRAG_CARD.grabY + Math.round(rect.top - top))
      })
    }
    finally {
      setTimeout(surface.dispose, 0)
    }
    return
  }
  if (!source.title && !source.previewElement)
    return
  const view = doc.defaultView
  const style = view?.getComputedStyle(doc.documentElement)
  const isDark = doc.documentElement.dataset.buddyTheme === 'dark'
  const bgCanvas = style?.getPropertyValue('--buddy-surface-canvas').trim() || (isDark ? '#18181b' : '#fafaf8')
  const bgSurface = style?.getPropertyValue('--buddy-surface-raised').trim() || (isDark ? '#27272a' : '#ffffff')
  const border = style?.getPropertyValue('--buddy-border-subtle').trim() || (isDark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(15, 23, 42, 0.16)')
  const textStrong = style?.getPropertyValue('--buddy-text-primary').trim() || (isDark ? '#f4f4f5' : '#0f172a')
  const textMuted = style?.getPropertyValue('--buddy-text-secondary').trim() || (isDark ? '#a1a1aa' : '#64748b')
  const accent = style?.getPropertyValue('--buddy-accent-solid').trim() || '#3b82f6'

  const { card, grabX, grabY, afterMount } = createRealPreviewCard(doc, source, bgCanvas, bgSurface, border, textStrong, textMuted, accent)
  doc.body.append(card)
  afterMount?.()
  data.setDragImage(card, grabX, grabY)
  const cleanup = () => card.remove()
  if (view?.setTimeout)
    view.setTimeout(cleanup, 0)
  else
    setTimeout(cleanup, 0)
}

export function createContentWindowDrag() {
  const session = shallowRef<Session | null>(null)
  let hosts: readonly ContentDragWindow[] = []
  let cursorPreview = false
  let released: { point: Point, pointerId: number, timeout: number, verifying: boolean } | undefined
  let awaitingDrop: number | undefined
  let releaseFeedback: (() => void) | undefined
  let restoreSource: (() => void) | undefined
  let highlighted: Element | null = null

  function highlight(element: Element | null = null, edge?: 'before' | 'after' | null) {
    if (highlighted === element && (highlighted?.getAttribute('data-native-insert') ?? null) === (edge ?? null))
      return
    highlighted?.removeAttribute('data-content-drop-active')
    highlighted?.removeAttribute('data-native-insert')
    element?.setAttribute('data-content-drop-active', '')
    if (edge)
      element?.setAttribute('data-native-insert', edge)
    highlighted = element
  }

  function clearPreview() {
    highlight(null)
    session.value?.source.clearPreview?.()
  }

  function endFeedback() {
    releaseFeedback?.()
    releaseFeedback = undefined
    restoreSource?.()
    restoreSource = undefined
    clearPreview()
  }

  function cancel() {
    const active = session.value
    if (released)
      active?.host.window.clearTimeout(released.timeout)
    if (awaitingDrop !== undefined)
      active?.host.window.clearTimeout(awaitingDrop)
    released = undefined
    awaitingDrop = undefined
    endFeedback()
    session.value = null
    active?.source.onDragActive?.(false)
  }

  function configure(windows: readonly ContentDragWindow[], compositorCursor = false) {
    cursorPreview = compositorCursor
    hosts = windows
    if (session.value && !hosts.some(host => host.window === session.value?.host.window))
      cancel()
  }

  function begin(source: Source, element: Element, properties: Pick<Session, 'type' | 'token' | 'pointerId'>) {
    const host = hosts.find(host => host.window.document === element.ownerDocument)
    if (!host || (host.kind !== 'main' && host.kind !== source.kind))
      return false
    cancel()
    session.value = {
      ...contentDragOrigin(source, host, element),
      ...properties,
      enteredHosts: new Set([host.window]),
      leftAllWindows: false,
      dropped: false,
      escaped: false,
    }
    source.onDragActive?.(true)
    return true
  }

  function startNative(event: DragEvent, source: Source) {
    const data = event.dataTransfer
    if (!event.isTrusted || event.type !== 'dragstart' || !data || !event.currentTarget)
      return false
    const token = crypto.randomUUID()
    const element = event.currentTarget as HTMLElement
    if (!begin(source, element, { type: 'native', token }))
      return false
    data.clearData()
    data.setData(mime, token)
    data.effectAllowed = 'move'
    const api = window.lexoraDesktop?.contentWindows
    const origin = session.value!.host
    if (source.kind === 'task' && cursorPreview && api && origin.window.innerWidth >= TASK_DRAG_CARD.width && origin.window.innerHeight >= TASK_DRAG_CARD.height) {
      const empty = element.ownerDocument.createElement('canvas')
      empty.width = empty.height = 1
      data.setDragImage(empty, 0, 0)
      const feedback = createFeedback(source.title ?? '', event, element, 'task', source)
      releaseFeedback = feedback.dispose
      void feedback.followCursor(api, event, feedback.resetGhost, origin.nativeName ?? origin.id).catch(feedback.resetGhost)
    }
    else {
      attachNativeDragImage(element, data, source)
    }
    if (source.kind === 'task')
      restoreSource = dimTaskDragSource(element, source.previewElement)
    return true
  }

  function startPointer(event: Event | undefined, element: Element | undefined, source: Source) {
    if (!event?.isTrusted || (event.type !== 'pointermove' && event.type !== 'pointerdown') || !('pointerId' in event) || !element)
      return false
    return begin(source, element, { type: 'pointer', pointerId: (event as PointerEvent).pointerId })
  }

  function findZone(host: ContentDragWindow, start: Element | null, x: number, y = 0) {
    const active = session.value
    if (!active)
      return null
    const hit = resolveContentDrop(active, host, start, { x, y }, 'explicit')
    return isContentDrop(hit) ? hit : null
  }

  function commit(hit: ContentDrop) {
    const active = session.value
    cancel()
    if (active)
      commitContentDrop(active.source, hit)
  }

  function native(event: DragEvent, host: ContentDragWindow) {
    const active = session.value
    const data = event.dataTransfer
    if (!active || active.type !== 'native' || !data || !event.isTrusted)
      return
    if (data.types.includes('Files'))
      return
    const hasMime = data.types.includes(mime)
    const legacyContextTransfer = active.source.kind === 'context' && host.window !== active.host.window
    if (!hasMime && !legacyContextTransfer)
      return
    if (event.type === 'drop' && hasMime && data.getData(mime) !== active.token)
      return
    if (active.source.kind === 'context')
      active.enteredHosts.add(host.window)
    const hit = findZone(host, event.target as Element | null, event.clientX, event.clientY)
    if (!hit) {
      if (active.source.kind === 'task' && event.type === 'drop')
        cancel()
      else
        clearPreview()
      return
    }
    if (event.type === 'dragover')
      previewContentDrop(active.source, hit, highlight)
    event.preventDefault()
    event.stopPropagation()
    data.dropEffect = 'move'
    if (event.type === 'drop') {
      active.dropped = true
      commit(hit)
    }
  }

  function pointerHit(event: PointerEvent) {
    const host = hosts.find(host => host.window === event.view)
    return host ? findZone(host, host.window.document.elementFromPoint(event.clientX, event.clientY), event.clientX, event.clientY) : null
  }

  function finishPointer(event: Event | undefined, canceled: boolean) {
    const active = session.value
    if (active?.type !== 'pointer')
      return false
    const pointer = event as PointerEvent | undefined
    if (!canceled && pointer?.isTrusted && pointer.type === 'pointerup' && pointer.button === 0 && pointer.buttons === 0 && pointer.pointerId === active.pointerId) {
      const hit = pointerHit(pointer)
      if (hit) {
        commit(hit)
        return true
      }
    }
    cancel()
    return false
  }

  async function verifyReleasedTask(host: ContentDragWindow, event: PointerEvent) {
    const active = session.value
    const up = released
    if (!up || up.verifying || !active || active.host.window === host.window || !event.isTrusted || event.buttons !== 0 || event.pointerId !== up.pointerId)
      return
    const point = { x: Math.round(event.clientX), y: Math.round(event.clientY) }
    const hit = findZone(host, event.target as Element | null, point.x, point.y)
    const api = window.lexoraDesktop?.contentWindows
    if (!api || hit?.type !== 'target' || !('position' in hit.zone))
      return cancel()
    up.verifying = true
    active.host.window.clearTimeout(up.timeout)
    const verified = await api.verifyTaskReturn(active.host.nativeName ?? active.host.id, up.point, host.nativeName ?? host.id, point).catch(() => false)
    if (released !== up || session.value !== active)
      return
    const current = verified && findZone(host, host.window.document.elementFromPoint(point.x, point.y), point.x, point.y)
    if (current && sameContentDrop(hit, current))
      commit(current)
    else
      cancel()
  }

  function listen(host: ContentDragWindow) {
    const doc = host.window.document
    const controller = new (doc.defaultView?.AbortController ?? AbortController)()
    const options = { capture: true, signal: controller.signal }
    let enterDepth = 0
    doc.addEventListener('pointerdown', (event) => {
      if ((released || awaitingDrop !== undefined) && event.isTrusted)
        cancel()
    }, options)
    doc.addEventListener('pointerup', (event) => {
      const active = session.value
      if (!cursorPreview || active?.type !== 'native' || active.source.kind !== 'task' || active.host.window !== host.window || released
        || !event.isTrusted || !event.isPrimary || event.pointerType !== 'mouse' || event.button !== 0 || event.buttons !== 0) {
        return
      }
      released = {
        pointerId: event.pointerId,
        point: { x: Math.round(event.clientX), y: Math.round(event.clientY) },
        timeout: host.window.setTimeout(cancel, 500),
        verifying: false,
      }
    }, options)
    doc.addEventListener('pointerover', event => verifyReleasedTask(host, event), options)
    const onNative = (event: DragEvent) => {
      if (session.value?.source.kind === 'context') {
        if (event.type === 'dragenter')
          enterDepth++
        else if (event.type === 'dragover' && enterDepth <= 0)
          enterDepth = 1
      }
      native(event, host)
    }
    for (const type of ['dragenter', 'dragover', 'drop'] as const)
      doc.addEventListener(type, onNative, options)
    doc.addEventListener('dragleave', (event) => {
      const active = session.value
      if (active?.source.kind === 'task') {
        if (!event.relatedTarget)
          clearPreview()
        return
      }
      enterDepth = Math.max(0, enterDepth - 1)
      const outsideBounds = event.clientX <= 0
        || event.clientY <= 0
        || event.clientX >= host.window.innerWidth
        || event.clientY >= host.window.innerHeight
      const leftViewport = outsideBounds || (!event.relatedTarget && enterDepth === 0)
      if (!leftViewport)
        return
      enterDepth = 0
      if (active?.type === 'native') {
        active.enteredHosts.delete(host.window)
        if (active.enteredHosts.size === 0)
          active.leftAllWindows = true
      }
      if (highlighted?.ownerDocument === doc || active?.type === 'native')
        clearPreview()
    }, options)
    doc.addEventListener('dragend', (event) => {
      const active = session.value
      if (active?.type !== 'native' || active.host.window !== host.window)
        return
      if (cursorPreview && active.source.kind === 'task' && event.isTrusted && !active.escaped && event.dataTransfer?.dropEffect === 'move') {
        // Cross-window dragend can precede the recipient's drop on native Wayland.
        awaitingDrop ??= host.window.setTimeout(cancel, 500)
        endFeedback()
        return
      }
      const detachOutside = active.source.kind === 'context'
        && !active.dropped
        && !active.escaped
        && active.source.detachOnOutsideDrop === true
        && event.dataTransfer?.dropEffect === 'none'
        && active.enteredHosts.size === 0
        && active.leftAllWindows
      const move = active.source.move
      cancel()
      if (detachOutside)
        void move(null, {})
    }, options)
    doc.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        if (session.value)
          session.value.escaped = true
        cancel()
      }
    }, options)
    let frame = 0
    let latest: PointerEvent | undefined
    doc.addEventListener('pointermove', (event) => {
      if (session.value?.type !== 'pointer' || event.pointerId !== session.value.pointerId)
        return
      latest = event
      frame ||= host.window.requestAnimationFrame(() => {
        frame = 0
        if (session.value?.type === 'pointer' && latest) {
          const hit = pointerHit(latest)
          previewContentDrop(session.value.source, hit ?? { type: 'invalid' }, highlight)
        }
      })
    }, options)
    doc.addEventListener('lostpointercapture', (event) => {
      if (session.value?.type === 'pointer' && session.value.pointerId === event.pointerId)
        cancel()
    }, options)
    host.window.addEventListener('blur', () => {
      if (session.value?.type === 'pointer' && session.value.host.window === host.window)
        cancel()
    }, { signal: controller.signal })
    return () => {
      if (frame)
        host.window.cancelAnimationFrame(frame)
      controller.abort()
    }
  }
  return { session, configure, startNative, startPointer, finishPointer, listen, cancel }
}
export const contentWindowDrag = createContentWindowDrag()
