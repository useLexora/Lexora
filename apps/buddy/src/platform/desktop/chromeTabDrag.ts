import type { ContentWindowDragGeometry, ContentWindowDragSession, ContentWindowPlacement, LexoraDesktopApi } from '@buddy-electron/shared/desktopApi'
import type { ContentDragHit, ContentDragKind, ContentDragMove, ContentDragSource, ContentDragWindow } from './contentWindowDrop'
import { TASK_DRAG_CARD } from '@buddy-electron/shared/contentWindowDragBadge'
import { readonly, shallowRef } from 'vue'
import { createFeedback } from './chromeTabDragFeedback'
import { documentHit, screenHit, singleWindowTaskHit } from './chromeTabDragHit'
import { commitContentDrop, contentDragOrigin, nearSourceStrip, previewContentDrop, sameContentDrop } from './contentWindowDrop'
import { dimTaskDragSource } from './taskDragSurface'

interface Point { x: number, y: number }
type Zone = Parameters<ContentDragMove>[1]

export interface LiveDetachHandle {
  nativeName: string
  commitFloat?: () => void
  commitToTarget: (targetId: string, zone: Zone) => unknown
  revert: () => void
}

export interface TabDragSource extends ContentDragSource {
  title: string
  icon?: string
  reuseWindow?: () => boolean
  detachLive?: (placement: ContentWindowPlacement) => Promise<LiveDetachHandle | null>
}
type Preview = Pick<LexoraDesktopApi['contentWindows'], 'beginDragPreview' | 'attachDragWindow' | 'updateDragPreview' | 'endDragPreview'>
const client = (e: PointerEvent) => ({ x: e.clientX, y: e.clientY })
const screenPoint = (e: PointerEvent) => ({ x: Math.round(e.screenX), y: Math.round(e.screenY) })

const COMPACT_PREVIEW_SIZE = {
  context: { width: 360, height: 240, grabX: 101, grabY: 18 },
  task: TASK_DRAG_CARD,
} as const

const COMMIT_WINDOW_BOUNDS = {
  context: { minW: 420, maxW: 720, fallbackW: 540, minH: 460, maxH: 680, fallbackH: 600 },
  task: { minW: 640, maxW: 920, fallbackW: 860, minH: 500, maxH: 680, fallbackH: 640 },
} as const

function clampInt(min: number, value: number, max: number) {
  return Math.max(min, Math.min(max, Math.round(value)))
}

function previewGeometry(kind: ContentDragKind, sourceBounds: DOMRect | null, zoomFactor = 1): ContentWindowDragGeometry {
  const zoom = Number.isFinite(zoomFactor) && zoomFactor > 0 ? zoomFactor : 1
  const preview = COMPACT_PREVIEW_SIZE[kind]
  const commit = COMMIT_WINDOW_BOUNDS[kind]
  const commitWidth = sourceBounds && sourceBounds.width >= 160
    ? clampInt(commit.minW, sourceBounds.width * zoom, commit.maxW)
    : commit.fallbackW
  const commitHeight = sourceBounds && sourceBounds.height >= 160
    ? clampInt(commit.minH, sourceBounds.height * zoom, commit.maxH)
    : commit.fallbackH
  return {
    ...preview,
    commitWidth,
    commitHeight,
    commitGrabX: Math.round(commitWidth * 0.25),
    commitGrabY: 18,
  }
}

function initialPlacement(geometry: ContentWindowDragGeometry, point: Point): ContentWindowPlacement {
  return {
    x: Math.round(point.x - geometry.grabX),
    y: Math.round(point.y - geometry.grabY),
    width: geometry.width,
    height: geometry.height,
  }
}

export function createChromeTabDrag() {
  const active = shallowRef(false)
  const supported = shallowRef(false)
  let hosts: readonly ContentDragWindow[] = []
  let preview: Preview | null = null
  let singleTaskHost: Window | undefined
  let activeOriginWindow: Window | undefined
  let disposeGesture: (() => void) | undefined
  const suppressClick = new WeakMap<Document, number>()
  const guards = new Map<Document, AbortController>()

  function configure(windows: readonly ContentDragWindow[], api: Preview | null, allowLocalPlacement = false) {
    const single = !api && allowLocalPlacement && windows.length === 1 && windows[0]?.kind === 'main' ? windows[0].window : undefined
    const lostOrigin = activeOriginWindow && !windows.some(host => host.window === activeOriginWindow)
    if (api !== preview || single !== singleTaskHost || lostOrigin)
      disposeGesture?.()
    singleTaskHost = single
    hosts = windows
    preview = api
    supported.value = !!api
    const documents = new Set(api || allowLocalPlacement ? windows.map(host => host.window.document) : [])
    for (const [doc, guard] of guards) {
      if (!documents.has(doc)) {
        guard.abort()
        guards.delete(doc)
        suppressClick.delete(doc)
      }
    }
    for (const doc of documents) {
      if (guards.has(doc) || !doc.defaultView)
        continue
      const guard = new doc.defaultView.AbortController()
      guards.set(doc, guard)
      const options = { capture: true, signal: guard.signal }
      doc.addEventListener('pointerdown', () => suppressClick.delete(doc), options)
      doc.addEventListener('click', (event) => {
        if (event.isTrusted && event.detail && 'pointerId' in event && event.pointerId === suppressClick.get(doc)) {
          suppressClick.delete(doc)
          event.preventDefault()
          event.stopImmediatePropagation()
        }
      }, options)
    }
  }

  function begin(down: PointerEvent, source: TabDragSource, handleOverride: HTMLElement | null = null, fromMove = false) {
    const handle = handleOverride ?? down.currentTarget as HTMLElement | null
    const doc = handle?.ownerDocument
    const owner = doc?.defaultView
    const host = hosts.find(host => host.window === owner)
    const api = preview
    const pointerStart = fromMove
      ? down.type === 'pointermove'
      : down.type === 'pointerdown' && down.button === 0
    if (!handle || !doc || !owner || !host || (!api && !(owner === singleTaskHost && source.kind === 'task')) || (host.kind !== 'main' && host.kind !== source.kind)
      || !down.isTrusted || !pointerStart || down.pointerType !== 'mouse' || !down.isPrimary || down.buttons !== 1 || down.altKey || down.ctrlKey || down.metaKey || down.shiftKey) {
      return false
    }
    // Capture on the document root: sidebar rows live inside a virtual list that may recycle the row element mid-drag.
    let captureHost: Element = doc.documentElement
    disposeGesture?.()
    try {
      captureHost.setPointerCapture(down.pointerId)
      if (!captureHost.hasPointerCapture(down.pointerId))
        return false
    }
    catch { return false }
    down.stopImmediatePropagation()
    const draggingTaskWindow = host.kind === 'task' && source.kind === 'task' && source.reuseWindow?.() === true
    const resourceTab = handle.closest('[data-resource-tab]')
    const container = handle.closest('[data-context-group], [data-pane-id], [data-content-window]')
    const bounds = container?.getBoundingClientRect() ?? null
    const feedback = createFeedback(source.title, down, handle, source.icon ?? (source.kind === 'task' ? 'task' : 'file'), source.kind === 'task' ? source : undefined)
    const events = new owner.AbortController()
    const options = { capture: true, signal: events.signal }
    let attachedSelf = false
    const locations = api ? hosts.map(({ window: w }) => ({ w, x: w.screenX, y: w.screenY })) : []
    const hostEffects = hosts.map(({ window: w }) => {
      const effect = new w.document.defaultView!.AbortController()
      const opts = { signal: effect.signal }
      w.addEventListener('pagehide', close, opts)
      w.addEventListener('resize', () => {
        if (w !== owner || !attachedSelf)
          close()
      }, opts)
      w.document.addEventListener('visibilitychange', () => {
        if (w.document.hidden)
          close()
      }, opts)
      return effect
    })
    let frame = 0
    let latest = down
    let restoreSource: (() => void) | undefined
    let dragging = false
    let ending = false
    let closed = false
    let sampled: ContentWindowDragSession | null = null
    let pending: Promise<void> | undefined
    let liveHandle: LiveDetachHandle | null = null
    let livePending: Promise<void> | undefined
    let liveAttachedName: string | undefined
    let committedLive = false
    let lastPreview: { point: Point | null, docked: boolean, dockTargetName?: string } | undefined
    let geometry: ContentWindowDragGeometry | undefined
    let markedPreviewRoot: HTMLElement | undefined

    function setFloatingPreviewMark(nativeName?: string) {
      const targetRoot = nativeName
        ? hosts.find(entry => (entry.nativeName ?? entry.id) === nativeName)?.window.document.documentElement
        : undefined
      if (markedPreviewRoot === targetRoot)
        return
      markedPreviewRoot?.removeAttribute('data-content-window-drag-preview')
      markedPreviewRoot = targetRoot
      markedPreviewRoot?.setAttribute('data-content-window-drag-preview', 'float')
    }

    const origin = contentDragOrigin(source, host, handle, () => Boolean(liveHandle))

    const releaseTicket = () => {
      const ticket = sampled?.ticket
      sampled = null
      return ticket
    }

    function close() {
      if (closed)
        return
      closed = true
      events.abort()
      for (const effect of hostEffects) effect.abort()
      owner!.cancelAnimationFrame(frame)
      if (captureHost.hasPointerCapture(down.pointerId))
        captureHost.releasePointerCapture(down.pointerId)
      setFloatingPreviewMark(undefined)
      const ticket = releaseTicket()
      if (ticket)
        void api!.endDragPreview(ticket).catch(() => {})
      if (liveHandle && !committedLive) {
        const revert = liveHandle.revert
        liveHandle = null
        revert()
      }
      restoreSource?.()
      feedback.dispose()
      activeOriginWindow = undefined
      disposeGesture = undefined
      if (dragging) {
        handle!.removeAttribute('data-content-pointer-drag')
        if (!api)
          doc!.documentElement.removeAttribute('data-task-drag-cursor')
        resourceTab?.removeAttribute('data-tab-lifted')
        active.value = false
        source.onDragActive?.(false)
        source.clearPreview?.()
      }
    }

    function schedule() {
      if (!frame && !closed && !ending)
        frame = owner!.requestAnimationFrame(paint)
    }

    function beginSample() {
      geometry ??= {
        ...previewGeometry(source.kind, bounds, owner!.devicePixelRatio),
        ...(draggingTaskWindow && { windowAnchor: { name: host!.nativeName!, point: screenPoint(down) } }),
      }
      pending ??= api!.beginDragPreview(geometry, draggingTaskWindow ? 'task-window' : source.kind === 'task' ? 'task' : null).then((result) => {
        if (!result) {
          close()
          return
        }
        if (closed) {
          void api!.endDragPreview(result.ticket).catch(() => {})
          return
        }
        sampled = result
        schedule()
      }).catch(close)
    }

    function ensureLiveWindow(e: PointerEvent) {
      if (!sampled || liveAttachedName || livePending || closed || (ending && !draggingTaskWindow))
        return
      const point = screenPoint(e)
      const isSelf = draggingTaskWindow || (host!.kind === 'context' && source.reuseWindow?.() === true)
      if (isSelf && host!.nativeName) {
        attachedSelf = true
        liveAttachedName = host!.nativeName
        resourceTab?.removeAttribute('data-tab-lifted')
        livePending = api!.attachDragWindow(sampled.ticket, host!.nativeName, point).then((ok) => {
          if (!ok && !closed) {
            attachedSelf = false
            liveAttachedName = undefined
            if (draggingTaskWindow)
              close()
            return
          }
          if (!closed)
            schedule()
        }).catch(() => {
          attachedSelf = false
          liveAttachedName = undefined
          if (draggingTaskWindow)
            close()
        }).finally(() => {
          livePending = undefined
        })
        return
      }
      if (!source.detachLive)
        return
      if (captureHost !== doc!.documentElement) {
        try {
          doc!.documentElement.setPointerCapture(down.pointerId)
          captureHost = doc!.documentElement
        }
        catch {}
      }
      const sourceZoom = sampled.hosts.find(entry => entry.name === (host!.nativeName ?? host!.id))?.zoomFactor ?? owner!.devicePixelRatio
      const geom = geometry ?? previewGeometry(source.kind, bounds, sourceZoom)
      livePending = source.detachLive(initialPlacement(geom, point)).then(async (detached) => {
        if (!detached)
          return
        if (closed || !sampled) {
          detached.revert()
          return
        }
        liveHandle = detached
        const ok = await api!.attachDragWindow(sampled.ticket, detached.nativeName, screenPoint(latest)).catch(() => false)
        if (closed || !ok) {
          if (!committedLive) {
            liveHandle = null
            detached.revert()
          }
          return
        }
        liveAttachedName = detached.nativeName
        schedule()
      }).catch(() => {}).finally(() => {
        livePending = undefined
      })
    }

    function hit(e: PointerEvent): ContentDragHit {
      if (!api)
        return owner === singleTaskHost ? singleWindowTaskHit(origin, client(e)) : { type: 'invalid' }
      if (locations.some(({ w, x, y }) => {
        if (w.closed)
          return true
        if (attachedSelf && w === owner)
          return false
        return w.screenX !== x || w.screenY !== y
      })) {
        return { type: 'invalid' }
      }
      if (sampled)
        return screenHit(origin, hosts, sampled, e, liveAttachedName ?? (draggingTaskWindow ? host!.nativeName : undefined), attachedSelf)
      const localPoint = client(e)
      if (source.kind === 'context' && !liveHandle && nearSourceStrip(origin, localPoint))
        return documentHit(origin, origin.host, localPoint)
      beginSample()
      return { type: 'invalid' }
    }

    function sendPreview(point: Point | null, docked: boolean, dockTargetName?: string) {
      if (!sampled || (source.kind !== 'task' && !liveAttachedName && !dockTargetName))
        return
      if (lastPreview?.point?.x === point?.x && lastPreview?.point?.y === point?.y && lastPreview?.docked === docked && lastPreview?.dockTargetName === dockTargetName)
        return
      lastPreview = { point, docked, dockTargetName }
      void api!.updateDragPreview(sampled.ticket, point, docked, dockTargetName).catch(close)
    }

    function paint() {
      frame = 0
      if (closed || ending || !dragging)
        return
      if (draggingTaskWindow && !source.reuseWindow?.()) {
        close()
        return
      }
      const target = hit(latest)
      if ((source.kind === 'context' && target.type === 'float') || draggingTaskWindow)
        ensureLiveWindow(latest)
      previewContentDrop(source, target, feedback.mark)
      let scale = 1
      if (sampled && source.kind === 'task' && (target.type === 'target' || target.type === 'stay')) {
        const targetName = target.type === 'target' ? target.nativeName : target.host.nativeName ?? target.host.id
        const sourceZoom = sampled.hosts.find(h => h.name === (host!.nativeName ?? host!.id))?.zoomFactor
        const targetZoom = sampled.hosts.find(h => h.name === targetName)?.zoomFactor
        if (sourceZoom && targetZoom)
          scale = sourceZoom / targetZoom
      }
      if (draggingTaskWindow) {
        feedback.resetGhost()
      }
      else if (target.type === 'pinned') {
        feedback.ghost(target.slot.element.ownerDocument, target.point)
      }
      else if (target.type === 'local') {
        feedback.ghost(target.hit.ownerDocument, target.point)
      }
      else if (target.type === 'stay') {
        const targetDocument = target.host.window.document
        const fromHistory = origin.strip.closest('[data-task-history]')
        // Returning from a sidebar-origin tear-off shows only the title row while the pointer is back inside the sidebar.
        if (fromHistory && targetDocument.elementFromPoint(target.point.x, target.point.y)?.closest('[data-task-history]'))
          feedback.titleGhost(targetDocument, target.point)
        else
          feedback.ghost(targetDocument, target.point, scale)
      }
      else if (target.type === 'task-return') {
        feedback.titleGhost(target.element.ownerDocument, target.point)
      }
      else if (target.type === 'target') {
        feedback.ghost(target.element.ownerDocument, target.point, scale)
      }
      else if (target.type === 'float' && !api) {
        feedback.ghost(doc!, client(latest))
      }
      else if (target.type === 'float' && sampled?.previewName) {
        try {
          if (!feedback.showDesktop(sampled.previewName)) {
            close()
            return
          }
        }
        catch {
          close()
          return
        }
      }
      else if (!(source.kind === 'task' && pending && !sampled)) {
        feedback.resetGhost()
      }
      if (!api)
        return
      if (target.type === 'float') {
        setFloatingPreviewMark(source.kind === 'context' ? liveAttachedName : undefined)
        sendPreview(screenPoint(latest), false)
      }
      else if (target.type === 'target') {
        setFloatingPreviewMark(undefined)
        sendPreview(null, true, target.nativeName)
      }
      else {
        setFloatingPreviewMark(undefined)
        sendPreview(draggingTaskWindow ? screenPoint(latest) : null, false)
      }
    }

    const matches = (e: PointerEvent) => e.isTrusted && e.pointerId === down.pointerId && e.pointerType === 'mouse' && (!e.view || e.view === owner)
    function captured() {
      return captureHost.isConnected && doc!.hasFocus() && captureHost.hasPointerCapture(down.pointerId)
    }
    function move(e: PointerEvent) {
      if (!matches(e) || ending)
        return
      if (e.buttons !== 1 || !captured()) {
        close()
        return
      }
      latest = e
      if (!dragging && (fromMove || Math.hypot(e.clientX - down.clientX, e.clientY - down.clientY) >= 6)) {
        dragging = true
        if (source.kind === 'task' && !draggingTaskWindow)
          restoreSource = dimTaskDragSource(handle!, source.previewElement)
        handle!.setAttribute('data-content-pointer-drag', '')
        if (!api) {
          doc!.documentElement.setAttribute('data-task-drag-cursor', '')
          const windows = owner!.lexoraDesktop?.contentWindows
          if (windows) {
            void feedback.followCursor(windows, e, schedule).then((visible) => {
              if (visible && !closed)
                doc!.documentElement.removeAttribute('data-task-drag-cursor')
            }).catch(() => {})
          }
        }
        resourceTab?.setAttribute('data-tab-lifted', '')
        suppressClick.set(doc!, down.pointerId)
        active.value = true
        source.onDragActive?.(true)
      }
      if (dragging) {
        e.preventDefault()
        schedule()
      }
    }

    async function finish(e: PointerEvent) {
      let target = hit(e)
      if (pending && !sampled) {
        await pending
        if (closed || !sampled)
          return
        target = hit(e)
      }
      if (draggingTaskWindow) {
        if (!source.reuseWindow?.()) {
          close()
          return
        }
        ensureLiveWindow(e)
      }
      if (livePending) {
        await livePending
        if (closed)
          return
        target = hit(e)
      }
      if (draggingTaskWindow && !source.reuseWindow?.()) {
        close()
        return
      }
      if (draggingTaskWindow && target.type !== 'target') {
        const ticket = releaseTicket()
        if (ticket)
          await api!.endDragPreview(ticket, screenPoint(e), undefined, true).catch(() => null)
      }
      else if (target.type === 'float') {
        if (!api) {
          close()
          source.move(null, { dropInOpener: { x: Math.round(e.clientX), y: Math.round(e.clientY) } })
          return
        }
        const ticket = releaseTicket()
        const isSelf = host!.kind === 'context' && source.reuseWindow?.() === true
        if (isSelf && !liveAttachedName && host!.nativeName && ticket) {
          const ok = await api!.attachDragWindow(ticket, host!.nativeName, screenPoint(e)).catch(() => false)
          if (ok)
            liveAttachedName = host!.nativeName
        }
        if (liveAttachedName && ticket) {
          committedLive = true
          const placement = await api!.endDragPreview(ticket, screenPoint(e), target.overName, true).catch(() => null)
          if (!closed && placement) {
            const handle = liveHandle
            liveHandle = null
            close()
            handle?.commitFloat?.()
            return
          }
          committedLive = false
        }
        else if (ticket && isSelf) {
          await api!.endDragPreview(ticket).catch(() => null)
        }
        else if (ticket) {
          const placement = await api!.endDragPreview(ticket, screenPoint(e), target.overName, false).catch(() => null)
          if (!closed && placement) {
            close()
            source.move(null, { placement })
            return
          }
        }
      }
      else if (target.type === 'target' || target.type === 'pinned') {
        if (source.kind === 'task' && api) {
          const name = target.type === 'pinned' ? host!.nativeName ?? host!.id : target.nativeName
          const ticket = releaseTicket()
          const accepted = ticket && await api!.endDragPreview(ticket, screenPoint(e), name, false).catch(() => null)
          if (closed || !accepted) {
            close()
            return
          }
          const verified = verifyTarget(target)
          if (!verified) {
            close()
            return
          }
          target = verified
        }
        if (target.type === 'pinned') {
          close()
          commitContentDrop(source, target)
          return
        }
        if (liveHandle) {
          committedLive = true
          const handle = liveHandle
          liveHandle = null
          close()
          handle.commitToTarget(target.id, target.zone)
          return
        }
        close()
        commitContentDrop(source, target)
        return
      }
      else if (target.type === 'local') {
        if (liveHandle) {
          const handle = liveHandle
          liveHandle = null
          handle.revert()
        }
        close()
        commitContentDrop(source, target)
        return
      }
      else if (target.type === 'task-return') {
        if (source.kind === 'task' && api) {
          const ticket = releaseTicket()
          if (ticket)
            await api.endDragPreview(ticket).catch(() => null)
        }
        close()
        commitContentDrop(source, target)
        return
      }
      close()
    }

    function verifyTarget(target: Extract<ContentDragHit, { type: 'target' | 'pinned' }>) {
      const destination = target.type === 'pinned' ? host : hosts.find(h => h.id === target.id)
      if (!destination || destination.window.closed || (draggingTaskWindow && source.reuseWindow?.() !== true))
        return null
      const next = documentHit(origin, destination, target.point)
      return (next.type === 'target' || next.type === 'pinned') && sameContentDrop(target, next) ? next : null
    }

    function up(e: PointerEvent) {
      if (!matches(e) || ending)
        return
      if (!dragging) {
        close()
        return
      }
      ending = true
      e.preventDefault()
      if (e.button === 0 && e.buttons === 0 && captured())
        void finish(e)
      else
        close()
    }
    function windowEnd(e: PointerEvent) {
      if (closed || ending || e.pointerId !== down.pointerId)
        return
      if (e.type === 'pointercancel') {
        close()
        return
      }
      if (!matches(e)) {
        close()
        return
      }
      up(e)
    }
    doc.addEventListener('pointermove', move, options)
    doc.addEventListener('pointerup', up, options)
    doc.addEventListener('pointercancel', (e) => {
      if (matches(e))
        close()
    }, options)
    doc.addEventListener('lostpointercapture', (e) => {
      if (!ending && e.pointerId === down.pointerId && !captureHost.hasPointerCapture(down.pointerId))
        close()
    }, options)
    doc.addEventListener('dragstart', (event) => {
      event.preventDefault()
      event.stopImmediatePropagation()
    }, options)
    doc.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        close()
      }
    }, options)
    owner.addEventListener('pointerup', windowEnd, options)
    owner.addEventListener('pointercancel', windowEnd, options)
    owner.addEventListener('blur', () => {
      if (!ending)
        close()
    }, { signal: events.signal })
    activeOriginWindow = owner
    disposeGesture = close
    return true
  }

  function start(down: PointerEvent, source: TabDragSource) {
    begin(down, source)
  }

  function startFromPointer(event: PointerEvent, handle: Element, source: TabDragSource) {
    if (!handle.ownerDocument.defaultView?.PointerEvent || !(event instanceof handle.ownerDocument.defaultView.PointerEvent))
      return false
    return begin(event, source, handle as HTMLElement, true)
  }

  function cancel() {
    disposeGesture?.()
  }

  return { active: readonly(active), supported: readonly(supported), configure, start, startFromPointer, cancel }
}

export const chromeTabDrag = createChromeTabDrag()
