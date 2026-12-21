import type { ShortcutScope } from '@buddy-shared/shortcuts/keybinding'
import type { WorkbenchCondition, WorkbenchContextValues } from '@buddy-shared/workbench/workbenchContext'
import type { ReadonlyJsonObject, ReadonlyJsonValue } from '@buddy-shared/workbench/workbenchState'
import type { WorkbenchMountTarget, WorkbenchPresentation } from '@buddy-shared/workbench/workbenchUi'
import { z } from 'zod'

export interface ResourceRef { readonly scheme: string, readonly id: string, readonly data: ReadonlyJsonObject }
export type ViewLocation = 'main' | 'context' | 'mount'
export type SplitDirection = 'left' | 'right' | 'up' | 'down'
export type DropPosition = SplitDirection | 'center'
export interface WorkbenchView {
  id: string
  type: string
  location: ViewLocation
  placement?: string
  interactionId?: string
  mountInstanceId?: string
  presentation?: WorkbenchPresentation
  resource: ResourceRef
  title: string
  state: ReadonlyJsonObject
}
export interface WorkbenchPane { readonly kind: 'pane', readonly id: string, readonly view: string | null }
export interface WorkbenchSplit {
  readonly kind: 'split'
  readonly id: string
  readonly axis: 'horizontal' | 'vertical'
  readonly ratio: number
  readonly first: WorkbenchNode
  readonly second: WorkbenchNode
}
export type WorkbenchNode = WorkbenchPane | WorkbenchSplit
export interface WorkbenchWindowLayout {
  root: WorkbenchNode
  activePane: string
  returnSlots: Record<string, PaneSlot>
}
export interface WorkbenchLayout {
  version: 2
  windows?: Record<string, WorkbenchWindowLayout>
  root: WorkbenchNode
  views: Record<string, WorkbenchView>
  activePane: string
  auxiliary: Record<string, ReadonlyJsonValue>
}
export interface ViewDescriptor {
  when?: WorkbenchCondition
  renderer: string
  id: string
  owner: string
  label: string
  locations: readonly [ViewLocation, ...ViewLocation[]]
  supports: (resource: ResourceRef) => boolean
  priority?: number
  prepareBeforeOpen?: boolean
  multiple: boolean
}
export interface ViewPlacement {
  when?: WorkbenchCondition
  id: string
  viewType: string
  location: 'mount'
  target: WorkbenchMountTarget
  interaction?: 'regions' | 'exclusive'
  presentation: WorkbenchPresentation
}
export type WorkbenchLauncherIcon = 'changes' | 'folder' | 'browser' | 'terminal' | 'extension' | 'branch' | 'graph' | { readonly url: string }
export interface WorkbenchLauncher {
  target?: 'files.sidebar' | 'resource.header'
  id: string
  owner: string
  label: string | (() => string)
  icon?: WorkbenchLauncherIcon
  order?: number
  when?: (values: WorkbenchContextValues) => boolean
  command: string
}
export type WorkbenchContextScope = `task:${string}` | `draft:${string}` | 'independent' | 'workspace'
export interface WorkbenchContextTarget {
  readonly fileTabId?: string
  readonly groupId: string
  readonly scope: WorkbenchContextScope
}
export interface CommandContext {
  contextTarget?: WorkbenchContextTarget
  source?: 'palette' | 'slash' | 'shortcut' | 'menu'
  arguments?: string
  view: WorkbenchView | null
  pane: WorkbenchPane | null
  values: Readonly<Record<string, boolean | string | number>>
}
export interface WorkbenchCommand {
  id: string
  label: string | (() => string)
  hidden?: boolean
  slash?: { name: string, description?: string, origin?: import('@buddy-shared/workbench/workbenchCommand').WorkbenchCommandOrigin }
  keybinding?: string | (() => string | undefined)
  alternateKeybindings?: readonly string[]
  shortcutScope?: ShortcutScope
  enabled?: (context: CommandContext) => boolean
  execute: (context: CommandContext) => unknown
}
export function fileResourceId(target: { directoryId: string, revision: number, path: string }): string {
  return JSON.stringify([target.directoryId, target.revision, target.path])
}

export function resourceKey(resource: ResourceRef): string {
  return JSON.stringify(resource.scheme === 'task' && typeof resource.data.branchId === 'string'
    ? [resource.scheme, resource.id, resource.data.branchId]
    : [resource.scheme, resource.id])
}
export function createPane(id: string = crypto.randomUUID()): WorkbenchPane {
  return { kind: 'pane', id, view: null }
}
export function createLayout(): WorkbenchLayout {
  const root = createPane()
  return { version: 2, root, views: {}, activePane: root.id, auxiliary: {} }
}
export function panes(node: WorkbenchNode): WorkbenchPane[] {
  return node.kind === 'pane' ? [node] : [...panes(node.first), ...panes(node.second)]
}
export function mainViews(layout: WorkbenchLayout): WorkbenchView[] {
  const attached = new Set(panes(layout.root).flatMap(pane => pane.view ?? []))
  return [...attached].flatMap(id => layout.views[id] ?? []).concat(Object.values(layout.views).filter(view => view.location === 'main' && !attached.has(view.id)))
}
export function mapNode(node: WorkbenchNode, id: string, replace: (node: WorkbenchNode) => WorkbenchNode): WorkbenchNode {
  if (node.id === id)
    return replace(node)
  if (node.kind === 'pane')
    return node
  const first = mapNode(node.first, id, replace)
  const second = mapNode(node.second, id, replace)
  return first === node.first && second === node.second ? node : { ...node, first, second }
}
export function removePane(node: WorkbenchNode, id: string): WorkbenchNode | null {
  if (node.id === id)
    return null
  if (node.kind === 'pane')
    return node
  const first = removePane(node.first, id)
  const second = removePane(node.second, id)
  if (!first || !second)
    return first ?? second
  return first === node.first && second === node.second ? node : { ...node, first, second }
}

export const paneSlotSchema = z.object({
  paneId: z.string(),
  split: z.object({
    id: z.string(),
    axis: z.enum(['horizontal', 'vertical']),
    ratio: z.number().min(0.15).max(0.85),
    first: z.boolean(),
    siblingId: z.string(),
    siblingViews: z.array(z.string()).max(64).readonly(),
  }).nullable(),
})
export type PaneSlot = z.infer<typeof paneSlotSchema>

export function taskWindowRecords(layout: WorkbenchLayout): ReadonlyJsonObject {
  const records = layout.auxiliary.taskWindows
  return records && typeof records === 'object' && !Array.isArray(records) ? records as ReadonlyJsonObject : {}
}

export function taskWindowRecord(value: ReadonlyJsonValue | undefined): { windowId: string, slot: PaneSlot | null, vacantPaneId?: string } | null {
  if (typeof value === 'string')
    return { windowId: value, slot: null }
  if (!value || typeof value !== 'object' || !('windowId' in value) || typeof value.windowId !== 'string')
    return null
  return { windowId: value.windowId, slot: paneSlotSchema.safeParse(value.slot).data ?? null, ...(typeof value.vacantPaneId === 'string' ? { vacantPaneId: value.vacantPaneId } : {}) }
}

export function capturePaneSlot(root: WorkbenchNode, paneId: string): PaneSlot | null {
  if (root.kind === 'pane')
    return root.id === paneId ? { paneId, split: null } : null
  const first = root.first.id === paneId
  if (first || root.second.id === paneId) {
    const sibling = first ? root.second : root.first
    return { paneId, split: { id: root.id, axis: root.axis, ratio: root.ratio, first, siblingId: sibling.id, siblingViews: panes(sibling).flatMap(pane => pane.view ?? []) } }
  }
  return capturePaneSlot(root.first, paneId) ?? capturePaneSlot(root.second, paneId)
}

function findNode(root: WorkbenchNode, id: string): WorkbenchNode | null {
  return root.id === id ? root : root.kind === 'split' ? findNode(root.first, id) ?? findNode(root.second, id) : null
}

export type PaneReturnPlan = { targetId: string, position: 'center' }
  | { targetId: string, position: SplitDirection, ratio: number, restored?: { paneId: string, splitId: string } }

export function planPaneReturn(root: WorkbenchNode, activePane: string, slot: PaneSlot | null): PaneReturnPlan {
  const candidates = panes(root)
  const original = candidates.find(pane => pane.id === slot?.paneId)
  if (slot) {
    if (original && !original.view)
      return { targetId: original.id, position: 'center' }
    const split = slot.split
    if (split && !findNode(root, slot.paneId) && !findNode(root, split.id) && slot.paneId !== split.id) {
      const sibling = findNode(root, split.siblingId) ?? candidates.find(pane => pane.view && split.siblingViews.includes(pane.view))
      if (sibling) {
        const direction = split.axis === 'horizontal' ? split.first ? 'left' : 'right' : split.first ? 'up' : 'down'
        return { targetId: sibling.id, position: direction, ratio: split.ratio, restored: { paneId: slot.paneId, splitId: split.id } }
      }
    }
  }
  const destination = candidates.find(pane => !pane.view) ?? original ?? candidates.find(pane => pane.id === activePane) ?? candidates[0]!
  return destination.view
    ? { targetId: destination.id, position: 'right', ratio: 0.5 }
    : { targetId: destination.id, position: 'center' }
}

export function applyPaneReturn(root: WorkbenchNode, id: string, plan: PaneReturnPlan) {
  const pane: WorkbenchPane = { kind: 'pane', id: plan.position === 'center' ? plan.targetId : plan.restored?.paneId ?? crypto.randomUUID(), view: id }
  if (plan.position === 'center')
    return { pane, root: mapNode(root, plan.targetId, () => pane) }
  const before = plan.position === 'up' || plan.position === 'left'
  return { pane, root: mapNode(root, plan.targetId, node => ({ kind: 'split', id: plan.restored?.splitId ?? crypto.randomUUID(), axis: plan.position === 'up' || plan.position === 'down' ? 'vertical' : 'horizontal', ratio: plan.ratio, first: before ? pane : node, second: before ? node : pane })) }
}

export function recoverableLayout(layout: WorkbenchLayout): WorkbenchLayout {
  const { windows, ...saved } = layout
  saved.views = Object.fromEntries(Object.entries(layout.views).filter(([, view]) => !view.interactionId))
  const children = Object.entries(windows ?? {})
  if (!children.length)
    return saved
  const roots = [layout.root, ...children.map(([, window]) => window.root)]
  while (roots.length > 1) {
    const first = roots.shift()!
    const second = roots.shift()!
    roots.push({ kind: 'split', id: crypto.randomUUID(), axis: 'horizontal', ratio: 0.5, first, second })
  }
  return { ...saved, root: roots[0]!, auxiliary: { ...saved.auxiliary, windowPartitions: {
    main: layout.root.id,
    windows: Object.fromEntries(children.map(([id, window]) => [id, { root: window.root.id, activePane: window.activePane, returnSlots: window.returnSlots }])),
  } } }
}

export function commandLabel(command: Pick<WorkbenchCommand, 'label'>): string {
  return typeof command.label === 'function' ? command.label() : command.label
}

export function commandKeybinding(command: Pick<WorkbenchCommand, 'keybinding'> | undefined): string | undefined {
  return typeof command?.keybinding === 'function' ? command.keybinding() : command?.keybinding
}
