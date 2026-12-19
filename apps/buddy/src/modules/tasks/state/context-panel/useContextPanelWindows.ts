import type { ContentWindowPlacement } from '@buddy-electron/shared/contentWindowPlacement'
import type { ClosePreparation } from '@buddy-shared/lifecycle/closePreparation'
import type { TaskContextTab } from '../../model/context-panel/taskContextPanel'
import type { useTaskContextPanel } from './useTaskContextPanel'
import { onScopeDispose, shallowReactive, shallowRef, watch } from 'vue'

export interface ContextWindowOpenOptions {
  inactive?: boolean
}

export interface ContextWindowHost {
  open: (id: string, placement?: ContentWindowPlacement, options?: ContextWindowOpenOptions) => Promise<void>
  has: (id: string) => boolean
  close: (id: string) => void
  focus: (id: string) => void
  onCloseRequest: (listener: (id: string) => Promise<boolean>) => () => void
  onClosing: (close: (id: string) => void) => () => void
  canPresent: (tab: TaskContextTab) => boolean
  canMove: (tab: TaskContextTab) => boolean
}

type Context = ReturnType<typeof useTaskContextPanel>

export type PrepareContextMove = (tabIds: readonly string[], signal: AbortSignal, preview?: boolean) => Promise<ClosePreparation | false>

export function useContextPanelWindows(context: Context, closeGroup: (id: string, signal: AbortSignal) => Promise<boolean>, onError: () => void, prepareMove?: PrepareContextMove) {
  const host = shallowRef<ContextWindowHost | null>(null)
  const pending = new Map<string, Promise<void>>()
  const transferringGroups = new Set<string>()
  const preparingTabs = new Set<string>()
  const closingGroups = shallowReactive(new Map<string, AbortController>())
  const collapseRevisionByTab = new Map<string, number>()
  let panelVisibilityRevision = 0
  watch(context.isOpen, () => panelVisibilityRevision++, { flush: 'sync' })

  function shouldReveal(ids: readonly string[]) {
    const visible = context.tabs.value.filter(tab => ids.includes(tab.id))
    return visible.length > 0 && visible.every(({ id }) => {
      const revision = collapseRevisionByTab.get(id)
      return revision === undefined || panelVisibilityRevision <= revision
    })
  }

  function ensure(id: string, owner: ContextWindowHost, placement?: ContentWindowPlacement, options?: ContextWindowOpenOptions) {
    if (owner.has(id))
      return Promise.resolve()
    const existing = pending.get(id)
    if (existing)
      return existing
    const request = owner.open(id, placement, options).finally(() => pending.delete(id))
    pending.set(id, request)
    return request
  }
  function returnToOrigins(ids: readonly string[], active: string | null) {
    const focused = context.focusedTab.value?.id
    const destinations = Map.groupBy(ids, id => context.originOf(id))
    for (const [group, members] of destinations)
      context.place(members, group, undefined, active)
    if (focused && ids.includes(focused))
      context.focusGroup(context.groupOf(focused))
  }
  function returnGroup(id: string, reveal: boolean) {
    const members = context.groupTabs(id).map(tab => tab.id)
    if (!members.length) {
      context.closeEmptyGroup(id)
      return
    }
    returnToOrigins(members, context.groupActiveTab(id)?.id ?? null)
    if (reveal && shouldReveal(members))
      void context.openPanel()
  }
  function connect(owner: ContextWindowHost) {
    host.value = owner
    const stopRequest = owner.onCloseRequest(async (id) => {
      if (!context.groupIds.value.includes(id) || transferringGroups.has(id) || closingGroups.has(id))
        return false
      const request = new AbortController()
      closingGroups.set(id, request)
      try {
        if (!context.groupTabs(id).length) {
          context.closeEmptyGroup(id)
          await Promise.resolve()
          return true
        }
        return await closeGroup(id, request.signal)
      }
      finally {
        closingGroups.delete(id)
      }
    })
    const stopClosing = owner.onClosing((id) => {
      closingGroups.get(id)?.abort()
      returnGroup(id, true)
    })
    const stop = watch(context.groupIds, (ids, previous) => {
      for (const id of collapseRevisionByTab.keys()) {
        if (context.groupOf(id) === 'main')
          collapseRevisionByTab.delete(id)
      }
      for (const id of previous ?? []) {
        if (!ids.includes(id) && owner.has(id) && !closingGroups.has(id))
          owner.close(id)
      }
      for (const id of ids) {
        if (owner.has(id) || pending.has(id))
          continue
        void ensure(id, owner).then(() => {
          if (host.value !== owner || !context.groupIds.value.includes(id))
            owner.close(id)
        }).catch(() => {
          if (host.value !== owner)
            return
          returnGroup(id, false)
          onError()
        })
      }
    }, { immediate: true })
    return () => {
      stop()
      stopRequest()
      stopClosing()
      for (const request of closingGroups.values()) request.abort()
      if (host.value === owner)
        host.value = null
    }
  }
  function canTransferTab(id: string) {
    const tab = context.allTabs.value.find(tab => tab.id === id)
    return !!tab && !!host.value?.canMove(tab)
  }
  function canInsertTab(id: string, target: string, before: string | null) {
    const from = context.groupOf(id)
    return from !== target && !!host.value && !transferringGroups.has(from) && !closingGroups.has(from) && !closingGroups.has(target)
      && (from !== 'main' || context.acceptsSlot(id, 'main', null))
      && (target === 'main' || (host.value.has(target) && canTransferTab(id)))
      && context.acceptsSlot(id, target, before)
  }
  function isGroupAvailable(groupId: string) {
    return groupId === 'main' || (context.groupIds.value.includes(groupId)
      && !closingGroups.has(groupId) && (!host.value || host.value.has(groupId)))
  }
  function canPresentTab(tab: TaskContextTab) {
    return host.value?.canPresent(tab) ?? true
  }
  function canOpenInGroup(tab: TaskContextTab, groupId: string) {
    return groupId !== 'main' && isGroupAvailable(groupId) && canPresentTab(tab)
  }
  async function revealIndependentBrowser(id: string, isCurrent: () => boolean) {
    const tab = context.allTabs.value.find(item => item.id === id)
    if (tab?.kind !== 'browser' || (tab.scope !== 'independent' && tab.scope !== 'workspace'))
      return false
    const selection = context.selectionScope.value
    const hiddenSource = () => selection === context.selectionScope.value && context.groupOf(id) === 'main'
      && context.allTabs.value.includes(tab) && !context.tabs.value.includes(tab) && isCurrent()
    return hiddenSource() && await transfer('main', 'new', { id, hiddenSource }) !== null
  }
  async function transfer(from: string, target: string, tab?: { id: string, beforeId?: string | null, placement?: ContentWindowPlacement, inactive?: boolean, hiddenSource?: () => boolean }): Promise<string | null> {
    const owner = host.value
    const ids = tab ? [tab.id] : context.groupTabs(from).map(tab => tab.id)
    const openingEmpty = !tab && from === 'main' && target === 'new' && !ids.length
    const beforeId = tab?.beforeId
    const returning = target === 'origin' && !context.groupIds.value.includes(target)
    const allowed = () => !closingGroups.has(from) && !closingGroups.has(target)
      && (!returning || ids.every(id => !closingGroups.has(context.originOf(id))))
      && (openingEmpty
        || (tab && beforeId !== undefined
          ? canInsertTab(tab.id, target, beforeId)
          : (from !== 'main' && (target === 'main' || returning)) || ids.every(canTransferTab)))
    if (!owner || (!ids.length && !openingEmpty) || transferringGroups.has(from) || target === from || (returning && from === 'main') || !allowed())
      return null
    const scope = context.selectionScope.value
    const id = target === 'new' ? crypto.randomUUID() : target
    if (!returning && target !== 'new' && id !== 'main' && (!context.groupIds.value.includes(id) || !owner.has(id)))
      return null
    const preparing = prepareMove
      ? ids.filter((member) => {
          const kind = context.allTabs.value.find(item => item.id === member)?.kind
          return kind === 'files' || kind === 'view'
        })
      : []
    if (preparing.some(member => preparingTabs.has(member)))
      return null
    if (!tab)
      transferringGroups.add(from)
    const preparation = new AbortController()
    let plan: ClosePreparation | null = null
    for (const member of preparing) preparingTabs.add(member)
    try {
      if (prepareMove && preparing.length) {
        const prepared = await prepareMove(preparing, preparation.signal, tab?.inactive)
        if (!prepared)
          return null
        plan = prepared
      }
      if (target === 'new')
        await ensure(id, owner, tab?.placement, tab?.inactive ? { inactive: true } : undefined)
      const members = context.groupTabs(from)
      const current = tab
        ? tab.hiddenSource?.() ?? members.some(member => member.id === tab.id)
        : members.length === ids.length && members.every((member, index) => member.id === ids[index])
          && (from !== 'main' || context.selectionScope.value === scope)
      if (host.value !== owner || !current || !allowed() || (!returning && id !== 'main' && !owner.has(id)))
        return null
      if (plan && !plan.validate())
        return null
      const detachPanel = !tab && from === 'main' && target === 'new' && context.isOpen.value
      const source = detachPanel ? context.getSource() : null
      if (openingEmpty) {
        context.openEmptyGroup(id)
        if (detachPanel)
          void context.closePanel(source)
        owner.focus(id)
        return id
      }
      const active = tab?.id ?? context.groupActiveTab(from)?.id ?? null
      if (returning) {
        returnToOrigins(ids, active)
      }
      else if (!context.place(ids, id, beforeId, active)) {
        return null
      }
      const focus = context.groupOf(active ?? ids[0]!)
      if (focus !== 'main') {
        if (detachPanel && !context.tabs.value.length) {
          for (const member of ids)
            collapseRevisionByTab.set(member, panelVisibilityRevision + 1)
          void context.closePanel(source)
        }
        if (!tab?.inactive)
          owner.focus(focus)
      }
      else {
        if (shouldReveal(ids))
          await context.openPanel()
        if (!tab?.inactive)
          owner.focus('main')
      }
      return focus
    }
    catch {
      onError()
      return null
    }
    finally {
      preparation.abort()
      for (const member of preparing) preparingTabs.delete(member)
      if (!tab)
        transferringGroups.delete(from)
      if (target === 'new' && owner.has(id) && !context.groupIds.value.includes(id))
        owner.close(id)
    }
  }
  onScopeDispose(() => host.value = null)
  return {
    canTransferTab,
    revealIndependentBrowser,
    isGroupAvailable,
    canPresentTab,
    canInsertTab,
    canOpenInGroup,
    connectGroupWindows: connect,
    focusWindow: (id: string) => host.value?.focus(id),
    transferTab: async (id: string, target: string, beforeId?: string | null, placement?: ContentWindowPlacement) =>
      (await transfer(context.groupOf(id), target, { id, beforeId, placement })) !== null,
    detachTabLive: (id: string, placement?: ContentWindowPlacement) =>
      transfer(context.groupOf(id), 'new', { id, placement, inactive: true }),
    transferGroup: async (from: string, target: string) =>
      (await transfer(from, target)) !== null,
  }
}
