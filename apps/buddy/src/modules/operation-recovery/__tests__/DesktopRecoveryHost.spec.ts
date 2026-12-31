// @vitest-environment jsdom
import type { DesktopRecoveryNotification } from '@buddy-electron/shared/desktopNotifications'
import type { ProductRecoveryItem } from '@buddy-shared/runtime/productRecovery'
import type { OperationRecoveryProps } from '../useOperationRecovery'
import type { TaskNoticesProps } from '@/modules/tasks/widgets/workspace/typing'
import { createBuddyUserContent } from '@buddy-shared/conversation/buddyUserContent'
import { deferred } from '@buddy-tests/deferred'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, shallowRef } from 'vue'
import { createNotificationActions } from '@/modules/notifications'
import DesktopTaskNotices from '@/modules/tasks/widgets/workspace/DesktopTaskNotices.vue'
import DesktopRecoveryHost from '../DesktopRecoveryHost.vue'

vi.mock('@/modules/tasks/ui', async () => ({ DesktopDraftConflictDialog: (await import('@/modules/tasks/widgets/workspace/DesktopDraftConflictDialog.vue')).default }))

const id = 'a'.repeat(64)
const otherId = 'b'.repeat(64)
const cleanups: (() => void)[] = []
afterEach(() => cleanups.splice(0).forEach(cleanup => cleanup()))

function item(overrides: Partial<ProductRecoveryItem> = {}): ProductRecoveryItem {
  return {
    id,
    commandId: 'edit-request',
    method: 'chat.editUserMessage',
    createdAt: '2026-10-01T00:00:00Z',
    state: 'not_accepted',
    sourceKind: 'conversation',
    conversationId: 'task',
    branchId: 'parent',
    draftId: 'edit-draft',
    content: createBuddyUserContent('Edited text'),
    canRestore: true,
    ...overrides,
  }
}

function button(text: string) {
  return [...document.querySelectorAll('button')].find(button => button.textContent?.trim() === text)
}

function mountRecovery(initial: ProductRecoveryItem) {
  const items = new Map([[initial.id, initial]])
  const runtime = {
    listRecovery: vi.fn(async (key: string) => items.has(key) ? [items.get(key)!] : []),
    restoreRecovery: vi.fn(async () => 'copy-draft'),
    acknowledgeRecovery: vi.fn(async (key: string) => { items.delete(key) }),
  }
  Object.defineProperty(window, 'lexoraDesktop', { configurable: true, value: { localChat: { runtime } } })
  const actions = createNotificationActions()
  const notifications = shallowRef<DesktopRecoveryNotification[]>([])
  const review = (recoveryId: string) => actions.dispatch({ type: 'review-operation', recoveryId })
  const openTask = vi.fn<OperationRecoveryProps['openTask']>(async () => true)
  const openDraft = vi.fn<OperationRecoveryProps['openDraft']>(async () => true)
  const checkingSubmission = shallowRef(false)
  const blockedSubmission = shallowRef<TaskNoticesProps['execution']['blockedSubmission']['value']>(null)
  const notices = {
    language: 'zh-CN',
    execution: { editingMessageId: shallowRef('message'), checkingSubmission, blockedSubmission, cancelEditUserMessage: () => false },
    status: { visibleChatBlocker: shallowRef(null), canRestartRuntime: shallowRef(false), runtimeError: shallowRef(null), runtimeState: shallowRef({ status: 'ready' }) },
  } as unknown as TaskNoticesProps
  const root = document.createElement('div')
  document.body.append(root)
  const app = createApp({ render: () => [h(DesktopTaskNotices, notices), h(DesktopRecoveryHost, {
    language: 'zh-CN',
    workspace: null,
    notifications: notifications.value,
    registerAction: actions.register,
    openTask,
    openDraft,
  })] })
  app.mount(root)
  cleanups.push(() => {
    app.unmount()
    root.remove()
    Reflect.deleteProperty(window, 'lexoraDesktop')
  })
  function notify(source: ProductRecoveryItem) {
    notifications.value = [{ id: `notice:${source.id}`, revision: source.state, kind: 'operation.recovery', origin: 'desktop', lifecycle: 'active', occurredAt: source.createdAt, attention: 'seen', action: { type: 'review-operation', recoveryId: source.id }, presentation: { title: 'desktop.recovery.title', description: `desktop.recovery.${source.state}`, icon: 'messageRetry' } }]
  }
  return { items, notifications, notify, openDraft, openTask, runtime, review, checkingSubmission, blockedSubmission }
}

const saveCopy = () => button('另存为新任务草稿')

describe('operation recovery actions', () => {
  it('keeps unknown feedback on the original edit without an actionable recovery or a stale result destination', async () => {
    const f = mountRecovery(item({ state: 'unknown', canRestore: false }))
    f.checkingSubmission.value = true
    await f.review(id)
    await nextTick()
    expect(document.body.textContent).toContain('正在自动核对这次编辑')
    expect(document.body.textContent).not.toContain('Edited text')
    for (const state of ['accepted', 'trust_changed'] as const) {
      f.items.set(id, item({ state, acceptedTarget: { conversationId: 'task', branchId: 'fork' } }))
      await f.review(id)
      expect(f.items.has(id)).toBe(true)
    }
    f.checkingSubmission.value = false
    f.items.clear()
    await f.review(id)
    await nextTick()
    expect(document.body.textContent).toContain('正在编辑历史消息')
    expect(document.body.textContent).not.toContain('正在自动核对这次编辑')
    expect(f.openTask).not.toHaveBeenCalled()
    expect(f.runtime.acknowledgeRecovery).not.toHaveBeenCalled()
  })

  it('explains a blocked duplicate only on its input and navigates only on explicit choice', async () => {
    const f = mountRecovery(item({ state: 'accepted', canRestore: false }))
    f.blockedSubmission.value = {}
    await nextTick()
    expect(document.body.textContent).toContain('已保留原稿并阻止重复发送')
    expect(button('查看任务')).toBeUndefined()
    const locate = vi.fn(async (_signal: AbortSignal) => false)
    f.blockedSubmission.value = { openTask: locate }
    await nextTick()
    expect(locate).not.toHaveBeenCalled()
    button('查看任务')!.click()
    await vi.waitFor(() => expect(document.body.textContent).toContain('未能打开指定目标'))
    expect(locate).toHaveBeenCalledOnce()
    expect(saveCopy()).toBeUndefined()
    expect(f.items.size).toBe(1)
    f.blockedSubmission.value = null
    await nextTick()
    expect(document.body.textContent).not.toContain('已保留原稿并阻止重复发送')
    expect(document.body.textContent).not.toContain('未能打开指定目标')
  })

  it('opens the source of an unsaved input without retiring it, and offers a separate copy', async () => {
    const f = mountRecovery(item({ method: 'composerDrafts.save', state: 'rejected' }))
    await f.review(id)
    await nextTick()
    expect(f.openTask).toHaveBeenCalledExactlyOnceWith('task', 'parent', expect.any(AbortSignal))
    expect(document.body.textContent).toContain('草稿未保存')
    expect(document.body.textContent).toContain('Edited text')
    expect(saveCopy()).toBeDefined()
    expect(f.items.has(id)).toBe(true)
    expect(f.runtime.acknowledgeRecovery).not.toHaveBeenCalled()
  })

  it('closes a withdrawn notification and invalidates the pending copy navigation', async () => {
    const source = item()
    const f = mountRecovery(source)
    f.notify(source)
    await f.review(id)
    await nextTick()
    const lateOpen = deferred<boolean>()
    f.openDraft.mockReturnValueOnce(lateOpen.promise)
    saveCopy()!.click()
    await vi.waitFor(() => expect(f.openDraft).toHaveBeenCalledTimes(1))
    f.notifications.value = []
    await vi.waitFor(() => expect(f.openDraft.mock.calls[0]![1].aborted).toBe(true))
    lateOpen.resolve(true)
    await vi.waitFor(() => expect(saveCopy()).toBeUndefined())
    expect(f.items.has(id)).toBe(true)
  })

  it('retires only the exact input after a successful copy; failed or superseded navigation retains both inputs', async () => {
    const f = mountRecovery(item())
    f.items.set(otherId, item({ id: otherId, content: createBuddyUserContent('Other text') }))
    await f.review(id)
    await nextTick()
    expect(document.body.textContent).toContain('Edited text')
    f.openDraft.mockResolvedValueOnce(false)
    saveCopy()!.click()
    await vi.waitFor(() => expect(document.body.textContent).toContain('未能打开指定目标'))
    const lateOpen = deferred<boolean>()
    f.openDraft.mockReturnValueOnce(lateOpen.promise)
    saveCopy()!.click()
    await vi.waitFor(() => expect(f.openDraft).toHaveBeenCalledTimes(2))
    await f.review(otherId)
    lateOpen.resolve(true)
    await nextTick()
    expect(document.body.textContent).toContain('Other text')
    expect(f.items.size).toBe(2)
    await f.review(id)
    await nextTick()
    saveCopy()!.click()
    saveCopy()!.click()
    await vi.waitFor(() => expect([...f.items.keys()]).toEqual([otherId]))
    expect(f.openDraft).toHaveBeenLastCalledWith('copy-draft', expect.any(AbortSignal))
    expect(f.runtime.acknowledgeRecovery).toHaveBeenCalledExactlyOnceWith(id)
    await f.review(id)
    await vi.waitFor(() => expect(saveCopy()).toBeUndefined())
  })
})
