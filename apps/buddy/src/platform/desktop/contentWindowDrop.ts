import type { ContentWindowDragPoint, ContentWindowPlacement } from '@buddy-electron/shared/desktopApi'
import type { DropZone } from './contentWindowDragZones'
import type { DropPosition, PaneReturnPlan } from '@/workbench/common/workbench'
import { resolveWorkbenchDrop } from '@/workbench/common/workbenchDrop'
import { nearestDropZone, tabInsertion } from './contentWindowDragZones'
import { requestTaskHistoryCrossWindowSort } from './taskHistorySortBridge'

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
  taskId?: string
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

export interface TaskHistorySortSlot {
  element: HTMLElement
  edge: Edge
  key: string
  group: string
  sourceTaskId: string
}

export type ContentDrop
  = | { type: 'local', point: Point, hit: Element }
    | { type: 'pinned', point: Point, slot: NonNullable<ReturnType<PinnedInsertion>> }
    | { type: 'task-return', point: Point, element: Element, slot?: TaskHistorySortSlot }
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

function taskHistorySlot(origin: ContentDragOrigin, hit: Element, point: Point): TaskHistorySortSlot | null {
  if (origin.source.kind !== 'task' || origin.host.kind !== 'task')
    return null
  const taskId = origin.source.taskId ?? origin.source.previewElement?.()?.dataset.resourceId
  if (!taskId)
    return null
  const wrapper = hit.closest<HTMLElement>('[data-row-key]')
  const key = wrapper?.dataset.rowKey
  const group = wrapper?.dataset.reorderGroup
  const element = wrapper?.querySelector<HTMLElement>('.desktop-task-row, .desktop-task-space-row')
  if (!wrapper || !key || !group || !element)
    return null
  const doc = wrapper.ownerDocument
  const sourceKey = `conversation:${taskId}`
  const sourceRow = [...doc.querySelectorAll<HTMLElement>('[data-task-history] [data-row-key]')].find(row => row.dataset.rowKey === sourceKey)
  if (!sourceRow || sourceRow === wrapper || sourceRow.dataset.reorderGroup !== group)
    return null
  const rect = element.getBoundingClientRect()
  if (rect.height <= 0 || point.x < rect.left || point.x >= rect.right || point.y < rect.top || point.y >= rect.bottom)
    return null
  return { element, edge: point.y < rect.top + rect.height / 2 ? 'before' : 'after', key, group, sourceTaskId: taskId }
}

function taskDrop(origin: ContentDragOrigin, host: ContentDragWindow, hit: Element, point: Point, same: boolean): ContentDragHit {
  const slot = same && origin.source.pinnedInsertion?.(point, hit)
  if (slot)
    return { type: 'pinned', point, slot }

  const stay = { type: 'stay', point, host } as const
  const history = hit.closest('[data-task-history]')
  if (history) {
    // Returning a detached task to the sidebar restores its original workspace slot; dropping on a row of its own list also places it there.
    if (!same && host.kind === 'main') {
      const sortSlot = taskHistorySlot(origin, hit, point)
      return sortSlot ? { type: 'task-return', point, element: history, slot: sortSlot } : { type: 'task-return', point, element: history }
    }
    return stay
  }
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
  return hit.type === 'local' || hit.type === 'pinned' || hit.type === 'task-return' || hit.type === 'target' || hit.type === 'new-window'
}

export function sameContentDrop(previous: ContentDrop, current: ContentDragHit) {
  if (previous.type === 'pinned' && current.type === 'pinned')
    return previous.slot.element === current.slot.element && previous.slot.edge === current.slot.edge
  if (previous.type === 'task-return' && current.type === 'task-return')
    return previous.element === current.element && previous.slot?.element === current.slot?.element && previous.slot?.edge === current.slot?.edge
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
    if (hit.type === 'pinned') {
      mark(hit.slot.element, hit.slot.edge)
    }
    else if (hit.type === 'task-return') {
      if (hit.slot)
        mark(hit.slot.element, hit.slot.edge)
      else
        mark(hit.element)
    }
    else if (hit.type === 'target') {
      mark(hit.element, hit.edge, hit.zone.position)
    }
    else {
      mark(hit.type === 'new-window' ? hit.element : undefined)
    }
  }
}

export function commitContentDrop(source: ContentDragSource, hit: ContentDrop) {
  switch (hit.type) {
    case 'local': return source.localDrop?.(hit.point, hit.hit)
    case 'pinned': return hit.slot.commit()
    case 'task-return': {
      if (hit.slot)
        requestTaskHistoryCrossWindowSort({ sourceKey: `conversation:${hit.slot.sourceTaskId}`, targetKey: hit.slot.key, position: hit.slot.edge })
      return source.move('main', {})
    }
    case 'target': return source.move(hit.id, hit.zone)
    case 'new-window': return source.move(null, hit.zone)
  }
}
