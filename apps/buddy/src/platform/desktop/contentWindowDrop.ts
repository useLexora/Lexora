import type { ContentWindowDragPoint, ContentWindowPlacement } from '@buddy-electron/shared/desktopApi'
import type { DropZone } from './contentWindowDragZones'
import type { DropPosition, PaneReturnPlan } from '@/workbench/common/workbench'
import { resolveWorkbenchDrop } from '@/workbench/common/workbenchDrop'
import { nearestDropZone, tabInsertion } from './contentWindowDragZones'

export type ContentDragKind = 'context' | 'task'
export interface ContentDragWindow { id: string, nativeName?: string, kind: ContentDragKind | 'main', window: Window }
export type ContentDragDestination = Pick<DropZone, 'beforeId' | 'paneId'> & { placement?: ContentWindowPlacement, dropInOpener?: ContentWindowDragPoint, position?: DropPosition }
export type ContentDragMove = (target: string | null, zone: ContentDragDestination) => unknown
type Point = ContentWindowDragPoint
type Edge = 'before' | 'after'
export type PinnedInsertion = (point: Point, hit: Element | null) => { element: HTMLElement, edge: Edge, commit: () => void } | null

export interface ContentDragSource {
  kind: ContentDragKind
  title?: string
  subtitle?: string
  previewElement?: () => HTMLElement | null
  move: ContentDragMove
  detachOnOutsideDrop?: boolean
  pinnedInsertion?: PinnedInsertion
  planTaskReturn?: (paneId: string, position: DropPosition, hostId: string) => PaneReturnPlan | null
  showTaskReturn?: (plan: PaneReturnPlan) => void
  localHover?: (point: Point, hit: Element | null) => void
  localDrop?: (point: Point, hit: Element | null) => void
  clearPreview?: () => void
  onDragActive?: (active: boolean) => void
}

export function contentDragOrigin(source: ContentDragSource, host: ContentDragWindow, handle: Element, liveDetached?: () => boolean) {
  const tab = handle.closest<HTMLElement>('[data-resource-tab]')
  return {
    source,
    host,
    strip: handle.closest('[data-content-tab-strip]') ?? handle.closest('[role="tablist"]') ?? handle,
    paneId: handle.closest<HTMLElement>('[data-pane-id]')?.dataset.paneId,
    tabId: tab?.dataset.resourceTab,
    pinned: tab?.dataset.pinned === 'true',
    liveDetached,
  }
}
export type ContentDragOrigin = ReturnType<typeof contentDragOrigin>

export type ContentDrop
  = | { type: 'local', point: Point, hit: Element }
    | { type: 'pinned', point: Point, slot: NonNullable<ReturnType<PinnedInsertion>> }
    | { type: 'target', id: string, nativeName: string, zone: ContentDragDestination, point: Point, element: Element, edge?: Edge | null, taskPreview?: PaneReturnPlan }
    | { type: 'new-window', element: Element, zone: DropZone }

export type ContentDragHit = ContentDrop
  | { type: 'invalid' }
  | { type: 'stay', point: Point, host: ContentDragWindow }
  | { type: 'float', overName?: string }

export function nearSourceStrip(origin: ContentDragOrigin, point: Point) {
  if (!origin.strip.isConnected)
    return false
  const rect = origin.strip.getBoundingClientRect()
  return Boolean(rect.width || rect.height) && point.x >= rect.left - 24 && point.x < rect.right + 24 && point.y >= rect.top - 48 && point.y < rect.bottom + 48
}

type DropMode = 'tear-off' | 'explicit'
const blocked = '[aria-modal="true"], dialog, [role="dialog"], [role="menu"], .n-dropdown-menu, .n-modal-mask, [data-content-window-overlays]'

function taskDrop(origin: ContentDragOrigin, host: ContentDragWindow, hit: Element, point: Point, same: boolean): ContentDragHit {
  const slot = same && origin.source.pinnedInsertion?.(point, hit)
  if (slot)
    return { type: 'pinned', point, slot }

  const stay = { type: 'stay', point, host } as const
  if (hit.closest('[data-task-history]'))
    return stay
  const drop = nearestDropZone(hit)
  if (drop?.zone.kind !== 'task' || drop.zone.newWindow)
    return stay
  const pane = drop.element.closest<HTMLElement>('[data-pane-id]')
  const paneId = pane?.dataset.paneId
  if (!pane || !paneId || (same && paneId === origin.paneId))
    return stay
  const position = resolveWorkbenchDrop(point, pane.getBoundingClientRect())
  if (!position)
    return stay
  const { planTaskReturn } = origin.source
  const taskPreview = planTaskReturn?.(paneId, position, host.id) ?? undefined
  if (planTaskReturn && !taskPreview)
    return stay
  return {
    type: 'target',
    id: host.id,
    nativeName: host.nativeName ?? host.id,
    point,
    element: pane,
    taskPreview,
    zone: { paneId: taskPreview?.targetId ?? paneId, position: taskPreview?.position ?? position },
  }
}

function contextDrop(origin: ContentDragOrigin, host: ContentDragWindow, hit: Element, point: Point, same: boolean, mode: DropMode): ContentDragHit {
  if (same && origin.strip.isConnected && origin.strip.contains(hit) && origin.source.localDrop)
    return { type: 'local', point, hit }
  const nativeName = host.nativeName ?? host.id
  const drop = nearestDropZone(hit)
  const strip = drop?.element.closest('[data-content-tab-strip]')
  if (drop?.zone.kind === 'context') {
    if (strip && !same && !drop.zone.newWindow) {
      const slot = tabInsertion(strip, hit, point.x, origin.pinned, origin.tabId)
      if (!slot)
        return { type: 'invalid' }
      return { type: 'target', id: host.id, nativeName, point, element: slot.element, edge: slot.edge, zone: { beforeId: slot.beforeId } }
    }
    if (mode === 'explicit') {
      if (drop.zone.newWindow)
        return { type: 'new-window', element: drop.element, zone: drop.zone }
      if (!same && !strip)
        return { type: 'target', id: host.id, nativeName, point, element: drop.element, zone: drop.zone }
    }
  }
  else if (drop && hit.closest('[data-content-tab-strip]')) {
    return { type: 'invalid' }
  }
  if (mode === 'explicit')
    return { type: 'invalid' }
  return same && nearSourceStrip(origin, point) ? { type: 'stay', point, host } : { type: 'float', overName: nativeName }
}

export function resolveContentDrop(origin: ContentDragOrigin, host: ContentDragWindow, hit: Element | null, point: Point, mode: DropMode): ContentDragHit {
  if (!hit || (host.kind !== 'main' && host.kind !== origin.source.kind) || hit.closest(blocked))
    return { type: 'invalid' }
  const same = host.window === origin.host.window && !origin.liveDetached?.()
  return origin.source.kind === 'task'
    ? taskDrop(origin, host, hit, point, same)
    : contextDrop(origin, host, hit, point, same, mode)
}

export function isContentDrop(hit: ContentDragHit): hit is ContentDrop {
  return hit.type === 'local' || hit.type === 'pinned' || hit.type === 'target' || hit.type === 'new-window'
}

export function sameContentDrop(previous: ContentDrop, current: ContentDragHit) {
  if (previous.type === 'pinned' && current.type === 'pinned')
    return previous.slot.element === current.slot.element && previous.slot.edge === current.slot.edge
  return previous.type === 'target' && current.type === 'target' && previous.id === current.id && previous.element === current.element
    && previous.zone.paneId === current.zone.paneId && previous.zone.position === current.zone.position && previous.zone.beforeId === current.zone.beforeId
}

export function previewContentDrop(source: ContentDragSource, hit: ContentDragHit, mark: (el?: Element, edge?: Edge | null, position?: DropPosition) => void) {
  if (hit.type === 'target' && hit.taskPreview) {
    source.showTaskReturn?.(hit.taskPreview)
    mark()
  }
  else if (hit.type === 'local') {
    source.localHover?.(hit.point, hit.hit)
    mark()
  }
  else {
    source.clearPreview?.()
    if (hit.type === 'pinned')
      mark(hit.slot.element, hit.slot.edge)
    else if (hit.type === 'target')
      mark(hit.element, hit.edge, hit.zone.position)
    else
      mark(hit.type === 'new-window' ? hit.element : undefined)
  }
}

export function commitContentDrop(source: ContentDragSource, hit: ContentDrop) {
  switch (hit.type) {
    case 'local': return source.localDrop?.(hit.point, hit.hit)
    case 'pinned': return hit.slot.commit()
    case 'target': return source.move(hit.id, hit.zone)
    case 'new-window': return source.move(null, hit.zone)
  }
}
