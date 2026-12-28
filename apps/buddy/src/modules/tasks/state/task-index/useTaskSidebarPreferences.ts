import type { DesktopTaskSidebarSection } from '@buddy-electron/shared/desktopApi'
import type { Ref } from 'vue'
import type { TaskSidebarLayoutPatch } from '../../contracts'
import { computed, readonly, shallowRef, watch } from 'vue'

interface TaskSidebarPreferencesConfig {
  desktop: {
    taskSidebar: {
      collapsed: boolean
      collapsedSections: readonly DesktopTaskSidebarSection[]
      collapsedSpaces: readonly string[]
      width: number | null
      spaceOrder?: readonly string[]
      taskOrder?: Readonly<Record<string, readonly string[]>>
      autoSortByActivity?: boolean
    }
  }
}

interface TaskSidebarPreferencesPatch {
  desktop: {
    taskSidebar: {
      collapsed?: boolean
      collapsedSections?: DesktopTaskSidebarSection[]
      collapsedSpaces?: string[]
      width?: number | null
      spaceOrder?: string[]
      taskOrder?: Record<string, string[]>
      autoSortByActivity?: boolean
    }
  }
}

interface TaskSidebarPreferencesSettings {
  config: Readonly<Ref<TaskSidebarPreferencesConfig | null>>
  updateSettings: (patch: TaskSidebarPreferencesPatch) => Promise<boolean>
}

export function useTaskSidebarPreferences(settings: TaskSidebarPreferencesSettings) {
  const persisted = computed(() => ({
    collapsed: settings.config.value?.desktop.taskSidebar.collapsed ?? false,
    collapsedSections: settings.config.value?.desktop.taskSidebar.collapsedSections ?? [],
    collapsedSpaces: settings.config.value?.desktop.taskSidebar.collapsedSpaces ?? [],
    width: settings.config.value?.desktop.taskSidebar.width ?? null,
    spaceOrder: [...(settings.config.value?.desktop.taskSidebar.spaceOrder ?? [])],
    taskOrder: Object.fromEntries(Object.entries(settings.config.value?.desktop.taskSidebar.taskOrder ?? {}).map(([key, ids]) => [key, [...ids]])),
    autoSortByActivity: settings.config.value?.desktop.taskSidebar.autoSortByActivity ?? true,
  }))
  const collapsedSections = shallowRef<ReadonlySet<DesktopTaskSidebarSection>>(new Set())
  const collapsedSpaceIds = shallowRef<ReadonlySet<string>>(new Set())
  const collapsed = shallowRef(false)
  const width = shallowRef<number | null>(null)
  const spaceOrder = shallowRef<readonly string[]>([])
  const taskOrder = shallowRef<Readonly<Record<string, readonly string[]>>>({})
  const autoSortByActivity = shallowRef(true)
  let pendingWrites = 0
  let writeQueue: Promise<unknown> = Promise.resolve()
  let manualOrderWrites = 0

  watch(persisted, (value) => {
    if (pendingWrites === 0)
      applyPersisted(value)
  }, { immediate: true })

  function applyPersisted(value: typeof persisted.value): void {
    collapsedSections.value = new Set(value.collapsedSections)
    collapsedSpaceIds.value = new Set(value.collapsedSpaces)
    collapsed.value = value.collapsed
    width.value = value.width
    spaceOrder.value = value.spaceOrder
    taskOrder.value = value.taskOrder
    autoSortByActivity.value = value.autoSortByActivity
  }

  function commit(patch: TaskSidebarPreferencesPatch, optimistic: () => void): Promise<boolean> {
    optimistic()
    pendingWrites += 1
    const settle = () => {
      pendingWrites -= 1
      if (pendingWrites === 0)
        applyPersisted(persisted.value)
    }
    const update = writeQueue.then(() => settings.updateSettings(patch))
    const result = update.then(
      (saved) => {
        settle()
        return saved
      },
      (error) => {
        settle()
        throw error
      },
    )
    writeQueue = result.then(() => undefined, () => undefined)
    return result
  }

  function isSectionExpanded(section: DesktopTaskSidebarSection): boolean {
    return !collapsedSections.value.has(section)
  }

  function isSpaceExpanded(spaceId: string): boolean {
    return !collapsedSpaceIds.value.has(spaceId)
  }

  function setSectionExpanded(
    section: DesktopTaskSidebarSection,
    expanded: boolean,
  ): Promise<boolean> {
    const next = new Set(collapsedSections.value)
    if (expanded)
      next.delete(section)
    else
      next.add(section)
    return commit(
      { desktop: { taskSidebar: { collapsedSections: [...next] } } },
      () => collapsedSections.value = next,
    )
  }

  function setSpaceExpanded(spaceId: string, expanded: boolean): Promise<boolean> {
    const next = new Set(collapsedSpaceIds.value)
    if (expanded)
      next.delete(spaceId)
    else
      next.add(spaceId)
    return commit(
      { desktop: { taskSidebar: { collapsedSpaces: [...next] } } },
      () => collapsedSpaceIds.value = next,
    )
  }

  function setLayout(layout: TaskSidebarLayoutPatch): Promise<boolean> {
    const patch = { ...layout }
    if (typeof patch.width === 'number')
      patch.width = Math.round(patch.width)
    return commit({ desktop: { taskSidebar: patch } }, () => {
      if (patch.collapsed !== undefined)
        collapsed.value = patch.collapsed
      if (patch.width !== undefined)
        width.value = patch.width
    })
  }

  function setSpaceOrder(ids: readonly string[]): Promise<boolean> {
    const next = [...ids]
    return commit(
      { desktop: { taskSidebar: { spaceOrder: next } } },
      () => spaceOrder.value = next,
    )
  }

  function setTaskOrder(scope: string, ids: readonly string[]): Promise<boolean> {
    const nextIds = [...ids]
    const next = { ...taskOrder.value, [scope]: nextIds }
    return commit(
      { desktop: { taskSidebar: { taskOrder: Object.fromEntries(Object.entries(next).map(([key, value]) => [key, [...value]])) } } },
      () => taskOrder.value = next,
    )
  }

  function clearTaskOrder(): Promise<boolean> {
    return commit(
      { desktop: { taskSidebar: { taskOrder: {} } } },
      () => taskOrder.value = {},
    )
  }

  function setManualTaskOrder(order: Readonly<Record<string, readonly string[]>>): Promise<boolean> {
    manualOrderWrites += 1
    const next = Object.fromEntries(Object.entries(order).map(([key, ids]) => [key, [...ids]]))
    return commit(
      { desktop: { taskSidebar: { autoSortByActivity: false, taskOrder: Object.fromEntries(Object.entries(next).map(([key, ids]) => [key, [...ids]])) } } },
      () => {
        autoSortByActivity.value = false
        taskOrder.value = next
      },
    )
  }

  function takeManualTaskOrderWrite(): boolean {
    const pending = manualOrderWrites > 0
    manualOrderWrites = 0
    return pending
  }

  function pruneSpaces(validSpaceIds: ReadonlySet<string>): void {
    if (validSpaceIds.size === 0 || collapsedSpaceIds.value.size === 0)
      return
    const next = new Set([...collapsedSpaceIds.value].filter(id => validSpaceIds.has(id)))
    if (next.size === collapsedSpaceIds.value.size)
      return
    void commit(
      { desktop: { taskSidebar: { collapsedSpaces: [...next] } } },
      () => collapsedSpaceIds.value = next,
    )
  }

  return {
    autoSortByActivity: readonly(autoSortByActivity),
    clearTaskOrder,
    collapsed: readonly(collapsed),
    collapsedSections: readonly(collapsedSections),
    collapsedSpaceIds: readonly(collapsedSpaceIds),
    isSectionExpanded,
    isSpaceExpanded,
    pruneSpaces,
    setLayout,
    setSectionExpanded,
    setSpaceExpanded,
    setSpaceOrder,
    setTaskOrder,
    setManualTaskOrder,
    takeManualTaskOrderWrite,
    spaceOrder: readonly(spaceOrder),
    taskOrder: readonly(taskOrder),
    width: readonly(width),
  }
}
