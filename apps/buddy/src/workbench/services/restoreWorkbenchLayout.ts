import type { JsonValue } from '@buddy-shared/workbench/workbenchState'
import type { WorkbenchLayout, WorkbenchNode, WorkbenchView, WorkbenchWindowLayout } from '../common/workbench'
import { workbenchPresentationSchema } from '@buddy-shared/workbench/workbenchUi'
import { createLayout, panes, paneSlotSchema, resourceKey } from '../common/workbench'

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
function windowLayout(root: WorkbenchNode, metadata: Record<string, unknown>): WorkbenchWindowLayout | null {
  const members = panes(root)
  if (!members.some(pane => pane.view))
    return null
  const returnSlots = Object.fromEntries(members.flatMap(({ view }) => {
    const slot = view && record(metadata.returnSlots) && paneSlotSchema.safeParse(metadata.returnSlots[view]).data
    return slot && view ? [[view, slot]] : []
  }))
  const active = members.find(pane => pane.id === metadata.activePane) ?? members[0]!
  return { root, activePane: active.id, returnSlots }
}

function readWindowPartitions(root: WorkbenchNode, metadata: unknown) {
  if (!record(metadata) || typeof metadata.main !== 'string' || !record(metadata.windows))
    return null
  const partitions = new Set([metadata.main])
  const children = Object.entries(metadata.windows)
  for (const [id, window] of children) {
    if (!id || id === 'main' || !record(window) || typeof window.root !== 'string' || partitions.has(window.root))
      return null
    partitions.add(window.root)
  }
  const roots = new Map<string, WorkbenchNode>()
  const collect = (node: WorkbenchNode): boolean => {
    if (!partitions.has(node.id))
      return node.kind === 'split' && collect(node.first) && collect(node.second)
    roots.set(node.id, node)
    return true
  }
  if (!collect(root) || roots.size !== partitions.size)
    return null
  const windows: Record<string, WorkbenchWindowLayout> = Object.create(null)
  for (const [id, raw] of children) {
    if (!record(raw) || typeof raw.root !== 'string')
      return null
    const window = windowLayout(roots.get(raw.root)!, raw)
    if (!window)
      return null
    windows[id] = window
  }
  return { root: roots.get(metadata.main)!, windows }
}

export function restoreWorkbenchLayout(value: unknown): WorkbenchLayout {
  const fallback = createLayout()
  if (!record(value) || (value.version !== 1 && value.version !== 2) || !record(value.views) || Object.keys(value.views).length > 512)
    return fallback
  const legacy = value.version === 1
  const views: Record<string, WorkbenchView> = Object.create(null)
  const legacyResources: JsonValue[] = []
  for (const [id, view] of Object.entries(value.views)) {
    if (!record(view) || view.id !== id || typeof view.type !== 'string' || typeof view.title !== 'string'
      || !record(view.resource) || typeof view.resource.scheme !== 'string' || typeof view.resource.id !== 'string'
      || !record(view.resource.data) || !record(view.state)) {
      continue
    }
    if (legacy && view.resource.scheme === 'task-resource') {
      if (record(view.resource.data.tab))
        legacyResources.push(view.resource.data.tab as JsonValue)
      continue
    }
    if (legacy && ['task-index', 'explorer', 'settings', 'automations', 'output'].includes(view.resource.scheme))
      continue
    let location = legacy ? ['task', 'draft'].includes(view.resource.scheme) ? 'main' : 'context' : view.location
    if (['workbench.top', 'workbench.bottom', 'workbench.floating'].includes(String(location)))
      location = 'mount'
    if (!['main', 'context', 'mount'].includes(String(location)))
      continue
    views[id] = { ...structuredClone(view), location } as unknown as WorkbenchView
    const presentation = workbenchPresentationSchema.safeParse(view.presentation)
    if (presentation.success)
      views[id]!.presentation = presentation.data
    else
      delete views[id]!.presentation
  }
  const seenNodes = new Set<string>()
  const seenResources = new Set<string>()
  const retained = new Set<string>()
  function restore(node: unknown, depth = 0): WorkbenchNode | null {
    if (!record(node) || depth > 32 || seenNodes.size >= 64 || typeof node.id !== 'string' || seenNodes.has(node.id))
      return null
    seenNodes.add(node.id)
    if (node.kind === 'pane') {
      if (!legacy && node.view === null)
        return { kind: 'pane', id: node.id, view: null }
      const candidates = legacy && Array.isArray(node.views) ? [node.active, ...node.views] : [node.view]
      const id = candidates.find(id => typeof id === 'string' && views[id]?.location === 'main' && !seenResources.has(resourceKey(views[id]!.resource)))
      if (typeof id !== 'string')
        return null
      retained.add(id)
      seenResources.add(resourceKey(views[id]!.resource))
      return { kind: 'pane', id: node.id, view: id }
    }
    if (node.kind !== 'split')
      return null
    const first = restore(node.first, depth + 1)
    const second = restore(node.second, depth + 1)
    return first && second ? { kind: 'split', id: node.id, axis: node.axis === 'vertical' ? 'vertical' : 'horizontal', ratio: typeof node.ratio === 'number' && Number.isFinite(node.ratio) ? Math.max(0.15, Math.min(0.85, node.ratio)) : 0.5, first, second } : first ?? second
  }
  let root = restore(value.root)
  if (legacy && record(value.docks)) {
    for (const dock of Object.values(value.docks)) {
      const pane = record(dock) ? restore(dock.pane) : null
      if (pane)
        root = root ? { kind: 'split', id: crypto.randomUUID(), axis: 'horizontal', ratio: 0.5, first: root, second: pane } : pane
    }
  }
  root ??= fallback.root
  const auxiliary = !legacy && record(value.auxiliary) ? structuredClone(value.auxiliary) as Record<string, JsonValue> : {}
  if (legacyResources.length)
    auxiliary.legacyResources = legacyResources
  const windows: NonNullable<WorkbenchLayout['windows']> = Object.create(null)
  if (Object.hasOwn(auxiliary, 'windowPartitions')) {
    const restored = readWindowPartitions(root, auxiliary.windowPartitions)
    delete auxiliary.windowPartitions
    if (restored) {
      root = restored.root
      Object.assign(windows, restored.windows)
    }
  }
  else if (!legacy && record(value.windows)) {
    for (const [windowId, window] of Object.entries(value.windows).slice(0, 64)) {
      if (!windowId || windowId === 'main' || !record(window))
        continue
      const tree = restore(window.root)
      if (!tree)
        continue
      const restored = windowLayout(tree, window)
      if (restored)
        windows[windowId] = restored
    }
  }
  const activePane = typeof value.activePane === 'string' && panes(root).some(pane => pane.id === value.activePane) ? value.activePane : panes(root)[0]!.id
  const paneIds = new Set([root, ...Object.values(windows).map(window => window.root)].flatMap(node => panes(node).map(pane => pane.id)))
  return { version: 2, root, ...(Object.keys(windows).length ? { windows } : {}), views: Object.fromEntries(Object.entries(views).filter(([id, view]) => (!view.interactionId) && (retained.has(id) || view.location !== 'main') && (view.mountInstanceId === undefined || (typeof view.mountInstanceId === 'string' && paneIds.has(view.mountInstanceId))))), activePane, auxiliary }
}
