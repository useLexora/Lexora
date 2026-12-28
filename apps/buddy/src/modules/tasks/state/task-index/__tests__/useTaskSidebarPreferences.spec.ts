import type { DesktopTaskSidebarSection } from '@buddy-electron/shared/desktopApi'
import { lexoraConfigPatchSchema } from '@buddy-electron/shared/desktopApiSchemas'
import { describe, expect, it } from 'vitest'
import { shallowRef } from 'vue'
import { useTaskSidebarPreferences } from '../useTaskSidebarPreferences'

interface SidebarTaskSidebar {
  collapsed: boolean
  collapsedSections: DesktopTaskSidebarSection[]
  collapsedSpaces: string[]
  width: number | null
  autoSortByActivity?: boolean
}

interface SidebarDesktopSettings {
  taskSidebar: SidebarTaskSidebar
}

interface SidebarDesktopPatch { taskSidebar: Partial<SidebarTaskSidebar> }

function createFixture(options: { failWrites?: boolean, initial?: SidebarDesktopPatch } = {}) {
  const desktop: SidebarDesktopSettings = {
    taskSidebar: {
      collapsed: false,
      collapsedSections: [],
      collapsedSpaces: [],
      width: null,
      ...options.initial?.taskSidebar,
    },
  }
  const config = shallowRef<{ desktop: SidebarDesktopSettings }>({ desktop })
  const writes: Array<SidebarDesktopPatch> = []
  const sidebar = useTaskSidebarPreferences({
    config,
    updateSettings: async (patch) => {
      lexoraConfigPatchSchema.parse(patch)
      if (options.failWrites)
        return false
      writes.push(patch.desktop)
      config.value = {
        desktop: {
          ...config.value.desktop,
          taskSidebar: { ...config.value.desktop.taskSidebar, ...patch.desktop.taskSidebar },
        },
      }
      return true
    },
  })
  return { sidebar, writes }
}

describe('task sidebar preferences', () => {
  it('persists independent preference patches with whole-pixel widths', async () => {
    const { sidebar, writes } = createFixture()
    await sidebar.setSectionExpanded('pinned', false)
    await sidebar.setSpaceExpanded('space-a', false)
    await sidebar.setLayout({ collapsed: false, width: 336.42 })
    await sidebar.setLayout({ collapsed: true })

    expect(writes).toEqual([
      { taskSidebar: { collapsedSections: ['pinned'] } },
      { taskSidebar: { collapsedSpaces: ['space-a'] } },
      { taskSidebar: { collapsed: false, width: 336 } },
      { taskSidebar: { collapsed: true } },
    ])
    expect(sidebar.isSectionExpanded('pinned')).toBe(false)
    expect(sidebar.isSpaceExpanded('space-a')).toBe(false)
    expect(sidebar.collapsed.value).toBe(true)
    expect(sidebar.width.value).toBe(336)
    await sidebar.setLayout({ width: null })
    expect(sidebar.width.value).toBe(null)
  })

  it('keeps the latest layout visible while an earlier fold finishes saving', async () => {
    const { sidebar } = createFixture()
    const fold = sidebar.setLayout({ collapsed: true })
    const reopen = sidebar.setLayout({ collapsed: false, width: 296 })
    await fold
    expect(sidebar.collapsed.value).toBe(false)
    expect(sidebar.width.value).toBe(296)
    await reopen
    expect(sidebar.width.value).toBe(296)
  })

  it('rolls back the optimistic change when the profile write fails', async () => {
    const { sidebar } = createFixture({ failWrites: true })
    await expect(sidebar.setLayout({ collapsed: true, width: 256 })).resolves.toBe(false)
    expect(sidebar.width.value).toBe(null)
    expect(sidebar.collapsed.value).toBe(false)
    await expect(sidebar.setSpaceExpanded('space-a', false)).resolves.toBe(false)
    expect(sidebar.isSpaceExpanded('space-a')).toBe(true)
  })

  it('defaults activity auto sorting on and reads a disabled preference from config', () => {
    expect(createFixture().sidebar.autoSortByActivity.value).toBe(true)
    expect(createFixture({ initial: { taskSidebar: { autoSortByActivity: false } } }).sidebar.autoSortByActivity.value).toBe(false)
  })

  it('clears manual task order when automatic sorting returns and switches to manual order atomically', async () => {
    const { sidebar, writes } = createFixture()
    await sidebar.setTaskOrder('tasks', ['b', 'a'])
    await sidebar.clearTaskOrder()
    expect(sidebar.taskOrder.value).toEqual({})
    await sidebar.setManualTaskOrder({ tasks: ['a'] })
    expect(sidebar.autoSortByActivity.value).toBe(false)
    expect(writes.at(-1)).toEqual({ taskSidebar: { autoSortByActivity: false, taskOrder: { tasks: ['a'] } } })
  })

  it('drops folded Spaces that disappeared while keeping the preference before Spaces load', async () => {
    const { sidebar, writes } = createFixture({
      initial: { taskSidebar: { collapsedSpaces: ['space-a', 'space-b'] } },
    })
    sidebar.pruneSpaces(new Set())
    expect([...sidebar.collapsedSpaceIds.value]).toEqual(['space-a', 'space-b'])
    expect(writes).toHaveLength(0)

    sidebar.pruneSpaces(new Set(['space-a']))
    await Promise.resolve()
    expect([...sidebar.collapsedSpaceIds.value]).toEqual(['space-a'])
    expect(writes.at(-1)).toEqual({ taskSidebar: { collapsedSpaces: ['space-a'] } })
  })
})
