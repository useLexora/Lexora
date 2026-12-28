import type { LocalExecution } from '../../../shared/executions/executionPresentationApi'
import type { UserQuestionRequest } from '../../../shared/questions/userQuestionApi'
import { describe, expect, it, vi } from 'vitest'
import { DesktopTaskbarAttention } from '../DesktopTaskbarAttention'

function fixture(kind: LocalExecution['kind'] = 'root') {
  const run = {
    approvalPolicy: 'policy',
    buddyId: 'reviewer',
    branchId: 'branch-1',
    completedAt: '2026-08-19T08:00:00.000Z',
    conversationId: 'conversation-1',
    errorCode: null,
    executionProfile: 'workspace_write',
    id: 'run-1',
    modelId: 'test-model',
    providerId: 'test-provider',
    purpose: 'chat',
    reasoningLevel: 'high',
    ...(kind === 'root' ? {} : { rootRunId: 'root' }),
    startedAt: '2026-08-19T07:59:00.000Z',
    status: 'completed',
    triggeringMessageId: 'message-1',
  }
  const execution: LocalExecution = {
    runId: run.id,
    threadId: 'thread',
    rootRunId: kind === 'root' ? run.id : 'root',
    parentRunId: kind === 'root' ? null : 'root',
    buddyId: run.buddyId,
    buddyName: '审查者',
    ordinal: kind === 'root' ? null : 2,
    kind,
    phase: 'closed',
    status: 'completed',
    startedAt: run.startedAt,
    completedAt: run.completedAt,
    updatedAt: run.completedAt,
    progress: null,
    toolCount: 1,
    usage: null,
    stopping: false,
    task: '检查发布产物',
    waitingFor: null,
    activeChildren: 0,
    canCancel: false,
    canAnswer: false,
    canSend: false,
    cleanup: 'clean',
    errorCode: null,
    affectedResources: [],
    questions: [],
  }
  const state = {
    settings: {
      notificationsEnabled: true,
      subtaskNotificationsEnabled: true,
      notifyWhenFocused: false,
      taskbarFlashEnabled: true,
    },
    focused: false,
    questions: [] as UserQuestionRequest[],
    flashes: [] as boolean[],
  }
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  const window = {
    isDestroyed: () => false,
    isFocused: () => state.focused,
    flashFrame: (value: boolean) => { state.flashes.push(value) },
    once(event: string, listener: (...args: unknown[]) => void) {
      const set = listeners.get(event) ?? new Set()
      set.add(listener)
      listeners.set(event, set)
    },
    removeListener(event: string, listener: (...args: unknown[]) => void) {
      listeners.get(event)?.delete(listener)
    },
  }
  const request = vi.fn(async (method: string) => {
    if (method === 'runs.get')
      return run
    if (method === 'executions.list')
      return [execution]
    if (method === 'questions.list')
      return state.questions
    throw new Error(`Unexpected ${method}`)
  })
  const attention = new DesktopTaskbarAttention({
    getSettings: () => state.settings,
    getWindow: () => window as never,
    isWindowFocused: () => state.focused,
    request,
  })
  const event = (type = 'run.completed', sequence = 8) => ({
    method: 'run.event',
    params: { createdAt: run.completedAt, payload: { errorCode: null }, runId: run.id, sequence, type },
  })
  const question = (overrides: Partial<UserQuestionRequest> = {}): UserQuestionRequest => ({
    id: 'question-1',
    runId: run.id,
    rootRunId: kind === 'root' ? run.id : 'root',
    conversationId: run.conversationId,
    branchId: run.branchId,
    toolCallId: 'call-1',
    mode: 'async',
    buddyName: '审查者',
    questions: [{ id: 'q1', question: '选择发布方式？', kind: 'single', options: [{ id: 'now', label: '立即发布' }, { id: 'later', label: '稍后发布' }] }],
    status: 'pending',
    response: null,
    createdAt: '2026-08-19T08:01:00.000Z',
    resolvedAt: null,
    ...overrides,
  })
  const questionEvent = (waiting = true, requestId = 'question-1') => ({
    method: 'questions.changed',
    params: { branchId: run.branchId, conversationId: run.conversationId, requestId, runId: run.id, waiting },
  })
  return { attention, event, listeners, request, state, window, question, questionEvent }
}

describe('desktopTaskbarAttention', () => {
  it('flashes the taskbar for completed runs while unfocused and stops on focus', async () => {
    const f = fixture()
    await f.attention.handle(f.event())
    expect(f.state.flashes).toEqual([true])
    for (const listener of f.listeners.get('focus') ?? [])
      listener()
    expect(f.state.flashes).toEqual([true, false])
  })

  it('skips flash when focused, disabled, or for suppressed subtasks', async () => {
    const focused = fixture()
    focused.state.focused = true
    await focused.attention.handle(focused.event())
    expect(focused.state.flashes).toEqual([])

    const disabled = fixture()
    disabled.state.settings.taskbarFlashEnabled = false
    await disabled.attention.handle(disabled.event())
    expect(disabled.state.flashes).toEqual([])

    const subtask = fixture('npc_child')
    subtask.state.settings.subtaskNotificationsEnabled = false
    await subtask.attention.handle(subtask.event())
    expect(subtask.state.flashes).toEqual([])
  })

  it('clears an active flash without waiting for focus', async () => {
    const f = fixture()
    await f.attention.handle(f.event())
    f.attention.clear()
    expect(f.state.flashes).toEqual([true, false])
  })

  it('flashes the taskbar once for a blocking answer wait while unfocused and re-arms for a new question', async () => {
    const f = fixture('root')
    f.state.questions = [f.question()]
    await Promise.all([f.attention.handle(f.questionEvent()), f.attention.handle(f.questionEvent())])
    expect(f.state.flashes).toEqual([true])
    await f.attention.handle(f.questionEvent())
    expect(f.state.flashes).toEqual([true])
    f.state.questions = [f.question({ id: 'question-2' })]
    await f.attention.handle(f.questionEvent(true, 'question-2'))
    expect(f.state.flashes).toEqual([true, true])
  })

  it('skips taskbar attention for question changes that are not a blocking wait or have no pending question', async () => {
    const f = fixture('root')
    f.state.questions = [f.question()]
    await f.attention.handle(f.questionEvent(false))
    expect(f.state.flashes).toEqual([])
    expect(f.request).not.toHaveBeenCalled()
    f.state.questions = []
    await f.attention.handle(f.questionEvent())
    expect(f.state.flashes).toEqual([])
  })

  it('honours taskbar, master, focus, and subtask settings for waiting-answer attention', async () => {
    const disabled = fixture('root')
    disabled.state.questions = [disabled.question()]
    disabled.state.settings.taskbarFlashEnabled = false
    await disabled.attention.handle(disabled.questionEvent())
    expect(disabled.state.flashes).toEqual([])

    const master = fixture('root')
    master.state.questions = [master.question()]
    master.state.settings.notificationsEnabled = false
    await master.attention.handle(master.questionEvent())
    expect(master.state.flashes).toEqual([])

    const focused = fixture('root')
    focused.state.questions = [focused.question()]
    focused.state.focused = true
    await focused.attention.handle(focused.questionEvent())
    expect(focused.state.flashes).toEqual([])

    const subtask = fixture('npc_child')
    subtask.state.questions = [subtask.question()]
    subtask.state.settings.subtaskNotificationsEnabled = false
    await subtask.attention.handle(subtask.questionEvent())
    expect(subtask.state.flashes).toEqual([])
  })

  it('rechecks focus after resolving the waiting question', async () => {
    const f = fixture('root')
    f.state.questions = [f.question()]
    const handling = f.attention.handle(f.questionEvent())
    f.state.focused = true
    await handling
    expect(f.state.flashes).toEqual([])
  })
})
