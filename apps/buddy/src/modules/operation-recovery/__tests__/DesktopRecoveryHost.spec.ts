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
import { reviewOperationKey } from '@/shared/navigation/reviewOperation'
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
    state: 'unknown',
    sourceKind: 'conversation',
    conversationId: 'task',
    branchId: 'parent',
    draftId: 'edit-draft',
    content: createBuddyUserContent('Edited text'),
    canRestore: false,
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
  const openEdit = vi.fn<OperationRecoveryProps['openEdit']>(async () => true)
  const notices = {
    language: 'zh-CN',
    execution: { editingMessageId: shallowRef('message'), editRecovery: shallowRef({ recoveryId: initial.id, message: '测试编辑提示' }), cancelEditUserMessage: () => false },
    restoration: { conflict: shallowRef(null), state: shallowRef('ready'), restore: async () => {}, resolveConflict: async () => false },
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
    openEdit,
  })] })
  app.provide(reviewOperationKey, review)
  app.mount(root)
  cleanups.push(() => {
    app.unmount()
    root.remove()
    Reflect.deleteProperty(window, 'lexoraDesktop')
  })
  function notify(source: ProductRecoveryItem) {
    notifications.value = [{ id: `notice:${source.id}`, revision: source.state, kind: 'operation.recovery', origin: 'desktop', lifecycle: 'active', occurredAt: source.createdAt, attention: 'seen', action: { type: 'review-operation', recoveryId: source.id }, presentation: { title: 'desktop.recovery.title', description: `desktop.recovery.${source.state}`, icon: 'messageRetry' } }]
  }
  return { items, notifications, notify, openDraft, openEdit, openTask, runtime, review }
}

describe('operation recovery actions', () => {
  it('opens the edit error by ID before its notification arrives, then opens only the confirmed result branch', async () => {
    const f = mountRecovery(item())
    f.items.set(otherId, item({ id: otherId, content: createBuddyUserContent('Another edit') }))
    button('查看这次编辑的恢复项')!.click()
    await vi.waitFor(() => expect(document.body.textContent).toContain('正在自动核对这次编辑是否已受理'))
    expect(document.body.textContent).toContain('Edited text')
    expect(document.body.textContent).not.toContain('Another edit')
    expect(button('打开编辑草稿')).toBeUndefined()
    expect(button('打开恢复草稿')).toBeUndefined()
    expect(button('已核对，移除此恢复项')).toBeUndefined()

    f.items.set(id, item({ state: 'accepted' }))
    button('重新核对')!.click()
    await vi.waitFor(() => expect(document.body.textContent).toContain('已确认受理'))
    expect(button('打开已受理的编辑分支')).toBeUndefined()
    expect(button('查看任务')).toBeUndefined()
    f.items.set(id, item({ state: 'accepted', acceptedTarget: { conversationId: 'task', branchId: 'fork' } }))
    button('重新核对')!.click()
    await vi.waitFor(() => expect(button('打开已受理的编辑分支')).toBeDefined())
    button('打开已受理的编辑分支')!.click()
    await vi.waitFor(() => expect(f.openTask).toHaveBeenCalledExactlyOnceWith('task', 'fork', expect.any(AbortSignal)))
    expect(f.items.has(id)).toBe(true)
  })

  it('opens a submitted draft’s receipt branch, never its source when the receipt target is missing', async () => {
    const source = item({ method: 'chat.startTurn', state: 'accepted' })
    const f = mountRecovery(source)
    await f.review(id)
    await nextTick()
    expect(button('查看任务')).toBeUndefined()
    const acceptedTarget = { conversationId: 'new-task', branchId: 'receipt-branch' }
    f.items.set(id, { ...source, acceptedTarget })
    button('重新核对')!.click()
    await vi.waitFor(() => expect(button('查看任务')).toBeDefined())
    button('查看任务')!.click()
    await vi.waitFor(() => expect(f.openTask).toHaveBeenCalledExactlyOnceWith('new-task', 'receipt-branch', expect.any(AbortSignal)))
    expect(f.items.has(id)).toBe(true)
  })

  it('opens only the recorded edit and revision, without clearing its recovery item', async () => {
    const f = mountRecovery(item({ state: 'not_accepted', canRestore: true, editTarget: { userMessageId: 'old-message', revision: '7' } }))
    await f.review(id)
    await nextTick()
    expect(document.body.textContent).toContain('已确认未受理')
    expect(button('另存为新任务草稿')).toBeDefined()
    f.openEdit.mockResolvedValueOnce(false)
    button('打开编辑草稿')!.click()
    await vi.waitFor(() => expect(document.body.textContent).toContain('未能打开指定目标'))
    expect(f.openEdit).toHaveBeenCalledExactlyOnceWith({ draftId: 'edit-draft', conversationId: 'task', branchId: 'parent', userMessageId: 'old-message', revision: '7' }, expect.any(AbortSignal))
    button('打开编辑草稿')!.click()
    await vi.waitFor(() => expect(button('打开编辑草稿')).toBeUndefined())
    expect(f.items.has(id)).toBe(true)
  })

  it('opens the source of an unsaved draft for conflict review and still offers a separate copy', async () => {
    const f = mountRecovery(item({ method: 'composerDrafts.save', state: 'rejected', canRestore: true }))
    await f.review(id)
    await nextTick()
    expect(f.openTask).toHaveBeenCalledExactlyOnceWith('task', 'parent', expect.any(AbortSignal))
    expect(document.body.textContent).toContain('草稿未保存')
    expect(button('保存为新草稿')).toBeDefined()
    expect(f.items.has(id)).toBe(true)
    button('重新核对')!.click()
    await vi.waitFor(() => expect(button('保存为新草稿')).toBeDefined())
    expect(f.openTask).toHaveBeenCalledTimes(1)
  })

  it('rechecks withdrawal instead of assuming non-acceptance or acknowledging an in-flight copy', async () => {
    const source = item({ state: 'rejected', canRestore: true })
    const f = mountRecovery(source)
    f.notify(source)
    await f.review(id)
    await nextTick()
    const lateOpen = deferred<boolean>()
    f.openDraft.mockReturnValueOnce(lateOpen.promise)
    button('打开恢复草稿')!.click()
    await vi.waitFor(() => expect(f.openDraft).toHaveBeenCalledTimes(1))
    f.items.set(id, item({ state: 'unknown' }))
    f.notifications.value = []
    await vi.waitFor(() => expect(document.body.textContent).toContain('正在自动核对这次编辑是否已受理'))
    lateOpen.resolve(true)
    await nextTick()
    expect(button('打开恢复草稿')).toBeUndefined()
    expect(button('已核对，移除此恢复项')).toBeUndefined()
    expect(f.items.has(id)).toBe(true)
  })

  it('does not acknowledge a failed or superseded draft navigation; opening the exact copy acknowledges only that item', async () => {
    const f = mountRecovery(item({ state: 'rejected', canRestore: true }))
    f.items.set(otherId, item({ id: otherId, state: 'trust_changed' }))
    await f.review(id)
    await nextTick()
    expect(button('打开编辑草稿')).toBeUndefined()
    f.openDraft.mockResolvedValueOnce(false)
    button('打开恢复草稿')!.click()
    await vi.waitFor(() => expect(document.body.textContent).toContain('未能打开指定目标'))
    expect(f.items.has(id)).toBe(true)
    const lateOpen = deferred<boolean>()
    f.openDraft.mockReturnValueOnce(lateOpen.promise)
    button('打开恢复草稿')!.click()
    await vi.waitFor(() => expect(f.openDraft).toHaveBeenCalledTimes(2))
    await f.review(otherId)
    lateOpen.resolve(true)
    await nextTick()
    expect(document.body.textContent).toContain('连接身份已变化')
    expect(button('已核对，移除此恢复项')).toBeUndefined()
    expect(f.items.has(id)).toBe(true)
    await f.review(id)
    await nextTick()
    button('打开恢复草稿')!.click()
    await vi.waitFor(() => expect(f.items.has(id)).toBe(false))
    expect(f.openDraft).toHaveBeenLastCalledWith('copy-draft', expect.any(AbortSignal))
    expect(f.items.has(otherId)).toBe(true)
    await f.review(id)
    await nextTick()
    expect(document.body.textContent).toContain('此恢复项已不可用')
    expect(button('打开恢复草稿')).toBeUndefined()
  })
})
