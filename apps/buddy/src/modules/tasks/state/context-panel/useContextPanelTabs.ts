import type { DesktopContextPanelMode } from '@buddy-electron/shared/desktopApi'
import type { Ref } from 'vue'
import type { ContextPanelScope, ContextPanelSelectionScope, TaskBrowserContextTab, TaskContextTab } from '../../model/context-panel/taskContextPanel'
import { computed, readonly, shallowReactive, shallowRef, watch } from 'vue'
import { contextPanelSelectionScope, isAgentBrowserTab, taskContextPanelScope } from '../../model/context-panel/taskContextPanel'
import { useContextTabSlots } from './useContextTabSlots'

export function useContextPanelTabs(options: {
  mode: Readonly<Ref<DesktopContextPanelMode>>
  scopeSpaceIds: Readonly<Ref<ReadonlyMap<string, string | null>>>
  conversationId: Readonly<Ref<string | null>>
  draftId: Readonly<Ref<string | null>>
}) {
  const resources = shallowRef<readonly TaskContextTab[]>([])
  const selections = shallowReactive(new Map<ContextPanelSelectionScope, string>())
  const windowSelections = shallowReactive(new Map<string, string>())
  const focusedGroup = shallowRef('main')
  const discardedScopes = new Set<ContextPanelScope>()
  const adoptedDrafts = new Map<ContextPanelScope, ContextPanelScope>()
  const taskScope = computed<ContextPanelScope>(() => options.conversationId.value
    ? taskContextPanelScope(options.conversationId.value)
    : options.draftId.value ? `draft:${options.draftId.value}` : 'workspace')
  const scope = computed<ContextPanelScope>(() => options.mode.value === 'independent' ? 'independent' : taskScope.value)
  const selectionScope = computed(() => selectionFor(taskScope.value))
  const slots = useContextTabSlots(resources, (a, b) => selectionFor(a.scope) === selectionFor(b.scope), tab => inScope(tab, selectionScope.value))
  const { groupOf, groupIds } = slots
  const tabs = computed(() => scopeTabs(selectionScope.value))
  const activeTab = computed(() => selectedTab(selectionScope.value))

  watch(options.mode, (mode, previousMode) => {
    const previous = selectedTab(selectionFor(taskScope.value, previousMode))
    if (previous && tabs.value.some(tab => tab.id === previous.id)
      && (mode === 'independent' || !selections.has(selectionScope.value))) {
      selections.set(selectionScope.value, previous.id)
    }
  }, { flush: 'sync' })
  watch([selectionScope, tabs], ([scope]) => {
    const tab = activeTab.value
    if (tab && scope.startsWith('space:') && selections.get(scope) !== tab.id)
      selections.set(scope, tab.id)
  }, { flush: 'sync' })

  function selectionFor(scope: ContextPanelScope, mode = options.mode.value) {
    return contextPanelSelectionScope(mode, scope, options.scopeSpaceIds.value)
  }
  function resolveScope(scope: ContextPanelScope) {
    const current = adoptedDrafts.get(scope) ?? scope
    return discardedScopes.has(current) ? null : current
  }
  function adoptDraft(draftId: string, conversationId: string) {
    const draftScope: ContextPanelScope = `draft:${draftId}`
    const destination = taskContextPanelScope(conversationId)
    adoptedDrafts.set(draftScope, destination)
    if (discardedScopes.has(destination) || !resources.value.some(tab => tab.scope === draftScope))
      return
    resources.value = resources.value.map(tab => tab.scope === draftScope ? { ...tab, scope: destination } : tab)
    const selected = selections.get(draftScope)
    if (selected && !selections.has(destination))
      selections.set(destination, selected)
    selections.delete(draftScope)
  }

  function inScope(tab: TaskContextTab, scope: ContextPanelSelectionScope) {
    return scope === 'independent' || (scope.startsWith('space:') ? selectionFor(tab.scope, 'space') === scope : tab.scope === scope)
  }

  function scopeTabs(scope: ContextPanelSelectionScope) {
    const visible = resources.value.filter(tab => groupOf(tab.id) === 'main' && inScope(tab, scope))
    return visible.toSorted((a, b) => Number(!!b.pinned) - Number(!!a.pinned))
  }

  function canAutoSelect(tab: TaskContextTab) {
    return !isAgentBrowserTab(tab) && !(tab.kind === 'terminal' && tab.background)
  }

  function selectedTab(scope: ContextPanelSelectionScope) {
    const tabs = scopeTabs(scope)
    return tabs.find(tab => tab.id === selections.get(scope)) ?? tabs.findLast(canAutoSelect) ?? null
  }

  function groupTabs(groupId: string) {
    return groupId === 'main' ? tabs.value : slots.windowTabs(groupId).toSorted((a, b) => Number(!!b.pinned) - Number(!!a.pinned))
  }

  function groupActiveTab(groupId: string) {
    if (groupId === 'main')
      return activeTab.value
    const members = groupTabs(groupId)
    return members.find(tab => tab.id === windowSelections.get(groupId)) ?? members.find(canAutoSelect) ?? null
  }

  function select(id: string) {
    const group = groupOf(id)
    if (group !== 'main')
      windowSelections.set(group, id)
    else if (tabs.value.some(tab => tab.id === id))
      selections.set(selectionScope.value, id)
  }

  function put(tab: TaskContextTab, activate = true, targetGroup?: string) {
    if (discardedScopes.has(tab.scope))
      return
    const exists = resources.value.some(item => item.id === tab.id)
    if (!exists && targetGroup && targetGroup !== 'main')
      slots.attach(tab.id, targetGroup)
    resources.value = exists
      ? resources.value.map(item => item.id === tab.id ? { ...tab, pinned: item.pinned } : item)
      : [...resources.value, tab]
    if (activate)
      rememberSelection(tab)
  }

  function rememberSelection(tab: TaskContextTab, selectedId = tab.id) {
    const group = groupOf(tab.id)
    if (group !== 'main')
      windowSelections.set(group, selectedId)
    else
      selections.set(selectionFor(tab.scope), selectedId)
  }

  function insertAfter(source: TaskContextTab, tab: TaskContextTab, activate: boolean) {
    if (discardedScopes.has(tab.scope) || resources.value.some(item => item.id === tab.id))
      return false
    if (!activate) {
      const group = groupOf(source.id)
      const current = group === 'main' ? selectedTab(selectionFor(source.scope)) : groupActiveTab(group)
      if (current)
        rememberSelection(source, current.id)
    }
    slots.insertAfter(source, tab)
    if (activate)
      rememberSelection(tab)
    return true
  }

  function closeEmptyGroup(id: string) {
    if (!slots.closeEmptyGroup(id))
      return false
    windowSelections.delete(id)
    if (focusedGroup.value === id)
      focusedGroup.value = 'main'
    return true
  }

  function close(id: string) {
    for (const [key, selected] of selections) {
      if (selected !== id)
        continue
      const tabs = scopeTabs(key)
      const index = tabs.findIndex(tab => tab.id === id)
      const next = tabs[index + 1] ?? tabs[index - 1]
      if (next)
        selections.set(key, next.id)
      else
        selections.delete(key)
    }
    const group = groupOf(id)
    slots.remove(id)
    if (group !== 'main' && !groupIds.value.includes(group)) {
      windowSelections.delete(group)
      if (focusedGroup.value === group)
        focusedGroup.value = 'main'
    }
    resources.value = resources.value.filter(tab => tab.id !== id)
  }

  function update(transform: (tab: TaskContextTab) => TaskContextTab) {
    resources.value = resources.value.map(transform)
  }

  function setPinned(id: string, pinned: boolean) {
    if (groupTabs(groupOf(id)).some(tab => tab.id === id))
      update(tab => tab.id === id ? { ...tab, pinned } : tab)
  }

  function move(id: string, targetId: string) {
    const groupId = groupOf(id)
    const members = groupTabs(groupId)
    const source = members.find(tab => tab.id === id)
    if (!source || id === targetId || !members.some(tab => tab.id === targetId && !!tab.pinned === !!source.pinned))
      return
    const selected = groupActiveTab(groupId)
    if (selected)
      select(selected.id)
    slots.move(id, targetId)
  }

  function place(ids: readonly string[], destination: string, beforeId?: string | null, activeId: string | null | undefined = ids[0]) {
    const previous = new Set(ids.map(groupOf))
    if (!slots.place(ids, destination, beforeId))
      return false
    const active = resources.value.find(tab => tab.id === activeId && ids.includes(tab.id))
    if (active) {
      if (destination === 'main')
        selections.set(selectionFor(active.scope), active.id)
      else
        windowSelections.set(destination, active.id)
    }
    for (const group of previous) {
      if (group === 'main' || groupIds.value.includes(group))
        continue
      windowSelections.delete(group)
      if (focusedGroup.value === group)
        focusedGroup.value = destination
    }
    return true
  }

  function restoreGroups(value: unknown) {
    slots.restore(value, (group, id) => windowSelections.set(group, id))
  }

  function retain(predicate: (tab: TaskContextTab) => boolean) {
    for (const tab of resources.value) {
      if (!predicate(tab))
        close(tab.id)
    }
  }

  function discard(scope: ContextPanelScope) {
    const removed = resources.value.filter(tab => tab.scope === scope)
    discardedScopes.add(scope)
    retain(tab => tab.scope !== scope)
    selections.delete(scope)
    return removed
  }

  function discardDraft(draftId: string) {
    const draftScope: ContextPanelScope = `draft:${draftId}`
    if (options.mode.value === 'independent') {
      const removed = resources.value.filter(tab => tab.scope === draftScope && tab.kind === 'terminal')
      for (const tab of removed) close(tab.id)
      resources.value = resources.value.map(tab => tab.scope === draftScope ? { ...tab, scope: 'independent' } : tab)
      selections.delete(draftScope)
      discardedScopes.add(draftScope)
      return removed
    }
    return discard(draftScope)
  }

  function snapshot(browser: (tab: TaskBrowserContextTab) => TaskBrowserContextTab | null = tab => tab) {
    const tabs = resources.value.map((tab) => {
      if (tab.kind === 'browser')
        return browser(tab)
      if (tab.kind === 'files') {
        const { comparisons: _, selection: _selection, treeTarget, ...files } = tab
        // Once the view has reported its position, do not replay a prior reveal on restart.
        return treeTarget && !tab.treeView ? { ...files, treeTarget } : files
      }
      if (tab.kind === 'terminal')
        return tab.sessionId ? { kind: tab.kind, id: tab.id, sessionId: tab.sessionId, scope: tab.scope, pinned: tab.pinned } : null
      return tab
    }).filter(tab => tab !== null)
    const kept = new Set(tabs.map(tab => tab.id))
    const groups = groupIds.value.flatMap((id) => {
      const group = slots.snapshot(id, kept)
      const active = groupActiveTab(id)?.id
      return group.tabs.length ? [{ ...group, active: active && kept.has(active) ? active : undefined }] : []
    })
    return { tabs, selections: [...selections].filter(([, id]) => kept.has(id)), ...(groups.length && { groups }) }
  }
  function restoreSelections(values: readonly (readonly [ContextPanelSelectionScope, string])[]) {
    for (const [scope, id] of values) {
      if (resources.value.some(tab => tab.id === id))
        selections.set(scope, id)
    }
  }

  return { place, resolveScope, acceptsSlot: slots.acceptsSlot, originOf: slots.originOf, openEmptyGroup: slots.openEmptyGroup, closeEmptyGroup, groupOf, groupTabs, groupActiveTab, groupIds, focusGroup: (id: string) => focusedGroup.value = id, focusedTab: computed(() => groupActiveTab(focusedGroup.value)), restoreGroups, snapshot, restoreSelections, activeTab: readonly(activeTab), tabs: readonly(tabs), resources: readonly(resources), scope: readonly(scope), selectionScope: readonly(selectionScope), select, rememberSelection, put, insertAfter, close, setPinned, move, update, retain, discard, discardDraft, adoptDraft }
}
