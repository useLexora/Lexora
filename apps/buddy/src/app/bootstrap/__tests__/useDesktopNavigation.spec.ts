import type { LocalNotification } from '@buddy-shared/notifications/notificationApi'
import type { DesktopNotification } from '@/modules/notifications/contracts'
import { deferred } from '@buddy-tests/deferred'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, shallowRef } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { DESKTOP_ROUTE_NAMES } from '@/shared/navigation/desktopRoutes'
import { useDesktopNavigation } from '../useDesktopNavigation'

const scopes: ReturnType<typeof effectScope>[] = []
afterEach(() => scopes.splice(0).forEach(scope => scope.stop()))

async function fixture(ready = Promise.resolve(), openExactBranch = false) {
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { name: DESKTOP_ROUTE_NAMES.tasks, path: '/tasks', component: {} },
    { name: DESKTOP_ROUTE_NAMES.settingsApp, path: '/settings/app', component: {} },
    { name: DESKTOP_ROUTE_NAMES.settingsModels, path: '/settings/models', component: {} },
  ] })
  await router.push('/tasks')
  const activeTaskId = shallowRef<string | null>(null)
  const spaceId = shallowRef<string | null>(null)
  let version = 0
  const select = (id: string | null, space: string | null = null) => {
    version += 1
    activeTaskId.value = id
    spaceId.value = space
  }
  const markSeen = vi.fn(async (_value: DesktopNotification) => true)
  const getRun = vi.fn(async (id: string) => ({ conversationId: id, branchId: `branch-${id}`, triggeringMessageId: `message-${id}` }))
  const activeBranchId = shallowRef<string | null>(null)
  const activateRunBranch = vi.fn(async (run: { branchId: string }) => {
    activeBranchId.value = run.branchId
    return true
  })
  const openTask = vi.fn(async (id: string, signal?: AbortSignal, branchId?: string) => {
    if (!signal?.aborted) {
      select(id)
      if (openExactBranch && branchId)
        activeBranchId.value = branchId
    }
  })
  const misses: string[] = []
  const errors: unknown[] = []
  const scope = effectScope()
  scopes.push(scope)
  const navigation = scope.run(() => useDesktopNavigation({
    router,
    ready,
    getRun,
    activeBranchId,
    activeViewId: activeTaskId,
    activateRunBranch,
    notifications: { markSeen },
    openUpdate: async () => {},
    onError: error => errors.push(error),
    onSearchMiss: () => misses.push('missing'),
    session: { activeTaskId, spaceId, navigationVersion: () => version, openTask, startTask: async id => select(null, id) },
  }))!
  return { activeBranchId, activateRunBranch, activeTaskId, errors, getRun, markSeen, misses, navigation, openTask, router, scope, select }
}

function notification(id: string): LocalNotification {
  return {
    id,
    revision: '1',
    attention: 'unseen',
    audience: 'device',
    lifecycle: 'resolved',
    origin: 'local-runtime',
    occurredAt: '2026-09-08T00:00:00.000Z',
    resolvedAt: '2026-09-08T00:00:00.000Z',
    kind: 'automation.run.completed',
    action: { type: 'open-conversation', conversationId: id, runId: id },
    payload: { automationId: id, automationName: id, errorCode: null },
  }
}

describe('desktop navigation intent', () => {
  const hit = {
    kind: 'message',
    conversationId: 'a',
    branchId: 'older-branch',
    messageId: 'older-message',
    title: 'task',
    role: 'assistant',
    snippet: 'text',
    matchCount: 1,
    createdAt: '2026-01-01T00:00:00Z',
    spaceId: null,
  } as const

  it('reveals the exact search branch and message without triggering run navigation, and opens titles normally', async () => {
    const f = await fixture(undefined, true)
    expect(await f.navigation.openSearchHit(hit, 'text')).toBe(true)
    const target = f.navigation.notificationTarget.value!
    expect(target).toMatchObject({ conversationId: 'a', branchId: 'older-branch', messageId: 'older-message', searchQuery: 'text', viewId: 'a' })
    expect(f.activeBranchId.value).toBe('older-branch')
    expect(f.activateRunBranch).not.toHaveBeenCalled()
    expect(f.navigation.resultIntent.value).toBeNull()
    expect(await f.navigation.openSearchHit({ ...hit, kind: 'task', matchCount: 0, conversationId: 'b' }, 'text')).toBe(true)
    expect(f.activeTaskId.value).toBe('b')
    expect(f.openTask).toHaveBeenLastCalledWith('b', expect.any(AbortSignal), undefined)
    expect(f.navigation.notificationTarget.value).toBeNull()
    target.onRevealed!(false)
    expect(f.misses).toEqual([])
  })

  it('reports a missing current search target and cancels stale navigation on a branch change', async () => {
    const f = await fixture(undefined, true)
    await f.navigation.openSearchHit(hit, 'text')
    f.navigation.notificationTarget.value!.onRevealed!(false)
    expect(f.misses).toEqual(['missing'])
    expect(f.navigation.notificationTarget.value).toBeNull()
    await f.navigation.openSearchHit(hit, 'text')
    const old = f.navigation.notificationTarget.value!
    f.activeBranchId.value = 'another'
    expect(f.navigation.notificationTarget.value).toBeNull()
    old.onRevealed!(false)
    expect(f.misses).toEqual(['missing'])
  })

  it('dispatches only the selected input conflict and marks that notification seen', async () => {
    const f = await fixture()
    const review = vi.fn()
    const id = 'ab'.repeat(32)
    const stop = f.navigation.registerNotificationAction('review-operation', review)
    try {
      const action = { type: 'review-operation' as const, recoveryId: id }
      const notice = {
        id,
        revision: 'rejected',
        kind: 'operation.recovery',
        origin: 'desktop',
        lifecycle: 'active',
        occurredAt: '2026-01-01T00:00:00Z',
        attention: 'unseen',
        action,
        presentation: { title: 'desktop.recovery.unsavedInput', description: 'desktop.recovery.rejected', icon: 'messageRetry' },
      } as const
      await f.navigation.openNotification(notice)
      expect(review).toHaveBeenCalledExactlyOnceWith(action)
      expect(f.markSeen).toHaveBeenCalledExactlyOnceWith(notice)
    }
    finally { stop() }
  })

  it('replaces the previous result intent without writing either receipt on click', async () => {
    const f = await fixture()

    await f.navigation.openNotification(notification('a'))
    const old = f.navigation.resultIntent.value!
    await f.navigation.openNotification(notification('b'))
    expect(old.current()).toBe(false)
    expect(f.markSeen).not.toHaveBeenCalled()
    await nextTick()
    expect(f.activeTaskId.value).toBe('b')
    expect(f.navigation.resultIntent.value).toMatchObject({ conversationId: 'b', resultRunId: 'b', location: { branchId: 'branch-b', triggeringMessageId: 'message-b' } })
  })

  it('uses the exact result path only for a native result notification', async () => {
    const f = await fixture()
    await f.navigation.openTarget({ conversationId: 'b', runId: 'b', reveal: 'result' })
    expect(f.openTask).toHaveBeenCalledWith('b', expect.any(AbortSignal), 'branch-b')
    expect(f.navigation.resultIntent.value?.resultRunId).toBe('b')
    expect(f.navigation.notificationTarget.value).toBeNull()
    await f.navigation.openTarget({ conversationId: 'b', runId: 'b' })
    expect(f.navigation.resultIntent.value).toBeNull()
    expect(f.navigation.notificationTarget.value?.messageId).toBe('message-b')
  })

  it('keeps only the latest target queued during initialization', async () => {
    const ready = deferred<void>()
    const f = await fixture(ready.promise)
    const a = f.navigation.openTarget({ conversationId: 'a', runId: 'a' })
    const b = f.navigation.openTarget({ conversationId: 'b', runId: 'b' })
    ready.resolve()
    await Promise.all([a, b])
    expect(f.activeTaskId.value).toBe('b')
    expect(f.navigation.notificationTarget.value).toEqual({ conversationId: 'b', branchId: 'branch-b', messageId: 'message-b' })
  })

  it.each(['route', 'task'])('cancels a queued target after a newer %s operation', async (operation) => {
    const ready = deferred<void>()
    const f = await fixture(ready.promise)
    const opening = f.navigation.openTarget({ conversationId: 'a', runId: 'a' })
    await nextTick()
    if (operation === 'route')
      await f.router.push('/settings/app')
    else
      f.select('manual')
    await nextTick()
    ready.resolve()
    await opening
    expect(f.activeTaskId.value).toBe(operation === 'task' ? 'manual' : null)
    expect(f.navigation.notificationTarget.value).toBeNull()
    expect(f.errors).toEqual([])
  })

  it('keeps the queued notification across automatic startup restoration', async () => {
    const ready = deferred<void>()
    const f = await fixture(ready.promise)
    const opening = f.navigation.openTarget({ conversationId: 'a', runId: 'a' })
    f.activeTaskId.value = 'restored'
    await nextTick()
    ready.resolve()
    await opening
    expect(f.activeTaskId.value).toBe('a')
    expect(f.navigation.notificationTarget.value).toEqual({ conversationId: 'a', branchId: 'branch-a', messageId: 'message-a' })
  })

  it('discards an old run lookup after A to B to A selection', async () => {
    const f = await fixture()
    const run = deferred<{ conversationId: string, branchId: string, triggeringMessageId: string }>()
    f.getRun.mockReturnValueOnce(run.promise)
    const a = f.navigation.openTask('a', 'a')
    await vi.waitFor(() => expect(f.getRun).toHaveBeenCalledWith('a'))
    expect(f.openTask).not.toHaveBeenCalled()
    await f.navigation.openTask('b')
    await f.navigation.openTask('a')
    run.resolve({ conversationId: 'a', branchId: 'old-branch', triggeringMessageId: 'old-message' })
    await a
    expect(f.activeTaskId.value).toBe('a')
    expect(f.navigation.notificationTarget.value).toBeNull()
    expect(f.activeBranchId.value).toBeNull()
  })

  it('provides the result location only after branch activation, without treating activation as a read', async () => {
    const f = await fixture()
    const loading = deferred<boolean>()
    f.activateRunBranch.mockImplementationOnce(async (run) => {
      await loading.promise
      f.activeBranchId.value = run.branchId
      return true
    })
    f.activeBranchId.value = 'another-branch'
    const opening = f.navigation.openNotification(notification('a'))
    await vi.waitFor(() => expect(f.activeTaskId.value).toBe('a'))
    expect(f.navigation.notificationTarget.value).toBeNull()
    expect(f.markSeen).not.toHaveBeenCalled()
    loading.resolve(true)
    await opening
    expect(f.activeBranchId.value).toBe('branch-a')
    expect(f.navigation.notificationTarget.value).toBeNull()
    expect(f.markSeen).not.toHaveBeenCalled()
    expect(f.navigation.resultIntent.value).toMatchObject({ resultRunId: 'a', location: { branchId: 'branch-a', triggeringMessageId: 'message-a' } })
    f.activeBranchId.value = 'other'
    f.activeBranchId.value = 'branch-a'
    expect(f.navigation.resultIntent.value).toBeNull()
  })

  it('does not highlight or mark seen when branch activation is unavailable', async () => {
    const f = await fixture()
    f.activeBranchId.value = 'running-branch'
    f.activateRunBranch.mockResolvedValueOnce(false)
    await f.navigation.openNotification(notification('a'))
    expect(f.activeBranchId.value).toBe('running-branch')
    expect(f.navigation.resultIntent.value).toBeNull()
    expect(f.navigation.notificationTarget.value).toBeNull()
    expect(f.markSeen).not.toHaveBeenCalled()
  })

  it('does not highlight or mark seen for an old branch after a newer navigation', async () => {
    const f = await fixture()
    const loading = deferred<boolean>()
    f.activateRunBranch.mockReturnValueOnce(loading.promise)
    const opening = f.navigation.openNotification(notification('a'))
    await vi.waitFor(() => expect(f.activateRunBranch).toHaveBeenCalled())
    await f.navigation.openTask('b')
    loading.resolve(true)
    await opening
    expect(f.activeTaskId.value).toBe('b')
    expect(f.navigation.notificationTarget.value).toBeNull()
    expect(f.markSeen).not.toHaveBeenCalled()
  })

  it('aborts a pending task lookup when the user leaves the task route', async () => {
    const f = await fixture()
    const load = deferred<void>()
    let signal: AbortSignal | undefined
    f.openTask.mockImplementationOnce(async (id, currentSignal) => {
      signal = currentSignal
      await load.promise
      if (!signal?.aborted)
        f.select(id)
    })
    const opening = f.navigation.openTask('a')
    await vi.waitFor(() => expect(signal).toBeDefined())
    await f.router.push('/settings/models')
    load.resolve()
    await opening
    expect(signal?.aborted).toBe(true)
    expect(f.activeTaskId.value).toBeNull()
    expect(f.router.currentRoute.value.path).toBe('/settings/models')
  })
})
