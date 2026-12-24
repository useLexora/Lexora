import type { ProductRecoveryEditTarget } from '@buddy-shared/runtime/productRecovery'
import type { TaskCapability } from '@/modules/tasks/contracts'
import { deferred } from '@buddy-tests/deferred'
import { describe, expect, it, onTestFinished } from 'vitest'
import { computed, shallowRef } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { ContributionRegistry } from '@/workbench/services/ContributionRegistry'
import { WorkbenchController } from '@/workbench/services/WorkbenchController'
import { useDesktopRecoveryNavigation } from '../useDesktopRecoveryNavigation'

const target: ProductRecoveryEditTarget = { conversationId: 'task', branchId: 'branch', draftId: 'draft', revision: '1', userMessageId: 'message' }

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
  const editing = deferred<void>()
  const resume = deferred<void>()
  const workspace = {
    session: { activeConversationId: shallowRef(target.conversationId), activeBranchId },
    restoration: {
      async openSavedEdit(_target: ProductRecoveryEditTarget, isFocused: () => boolean) {
        editing.resolve()
        await resume.promise
        return isFocused()
      },
    },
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
  return { navigation, router, activeBranchId, activeViewId, abort, open, editing, resume, state: () => controller.layout.views[viewId]!.state }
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

  it('invalidates a pending edit when focus switches to a different view', async () => {
    const f = await fixture()
    const pending = f.navigation.openRecoveryEdit(target, f.abort.signal)
    await f.editing.promise
    f.activeViewId.value = 'other'
    f.resume.resolve()
    expect(await pending).toBe(false)
  })
})
