import type { TaskCapability } from '@/modules/tasks/contracts'
import { deferred } from '@buddy-tests/deferred'
import { describe, expect, it, onTestFinished } from 'vitest'
import { computed, shallowRef } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { ContributionRegistry } from '@/workbench/services/ContributionRegistry'
import { WorkbenchController } from '@/workbench/services/WorkbenchController'
import { useDesktopRecoveryNavigation } from '../useDesktopRecoveryNavigation'

const target = { conversationId: 'task', branchId: 'branch' }

async function fixture(ready = Promise.resolve()) {
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/tasks', component: {} },
    { path: '/settings', component: {} },
  ] })
  await router.push('/tasks')
  const controller = new WorkbenchController(new ContributionRegistry())
  onTestFinished(() => controller.dispose())
  controller.registry.register('tasks', scope => scope.view({ id: 'task', renderer: 'task', label: 'Task', locations: ['main'], supports: () => true, multiple: true }))
  const resource = { scheme: 'task', id: target.conversationId, data: { branchId: target.branchId } }
  const viewId = (await controller.open(resource, 'Task', { state: { viewMode: 'canvas', anchor: 'here' } }))!
  const activeBranchId = shallowRef(target.branchId)
  const activeViewId = shallowRef<string | null>(viewId)
  const workspace = {
    session: { activeConversationId: shallowRef(target.conversationId), activeBranchId },
  }
  const task = { workspace } as TaskCapability
  const navigation = useDesktopRecoveryNavigation(router, ready, {
    controller,
    focusedTask: computed(() => task),
    activeViewId: computed(() => activeViewId.value),
    revealTask: async () => {},
  })
  const abort = new AbortController()
  const open = () => navigation.openRecoveryTask(target.conversationId, target.branchId, abort.signal)
  return { navigation, router, activeBranchId, activeViewId, abort, open, state: () => controller.layout.views[viewId]!.state }
}

describe('desktop recovery navigation', () => {
  it('leaves the canvas untouched when cancelled before startup completes', async () => {
    const ready = deferred<void>()
    const f = await fixture(ready.promise)
    const pending = f.open()
    f.abort.abort()
    ready.resolve()
    expect(await pending).toBe(false)
    expect(f.state().viewMode).toBe('canvas')
  })

  it('matches the workspace branch and route before changing the view mode', async () => {
    const f = await fixture()
    f.activeBranchId.value = 'other'
    expect(await f.open()).toBe(false)
    f.activeBranchId.value = target.branchId
    await f.router.push('/settings')
    expect(f.navigation.recoveryWorkspace.value).toBeNull()
    expect(await f.open()).toBe(false)
    expect(f.state().viewMode).toBe('canvas')
    await f.router.push('/tasks')
    expect(await f.open()).toBe(true)
    expect(f.state()).toEqual({ viewMode: 'chat', anchor: 'here' })
  })

  it('leaves the original canvas intact when focus changes during navigation', async () => {
    const ready = deferred<void>()
    const f = await fixture(ready.promise)
    const pending = f.open()
    f.activeViewId.value = 'other'
    ready.resolve()
    expect(await pending).toBe(false)
    expect(f.state().viewMode).toBe('canvas')
  })
})
