import type { LocalExecution } from '../../../shared/executions/executionPresentationApi'
import type { UserQuestionRequest } from '../../../shared/questions/userQuestionApi'
import { describe, expect, it, vi } from 'vitest'
import { DesktopNotificationService } from '../DesktopNotificationService'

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
    task: '检查发布产物\n  与升级路径',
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
    supported: true,
    appOpened: false,
    settings: { notificationsEnabled: true, subtaskNotificationsEnabled: true, notifyWhenFocused: false, taskbarFlashEnabled: true },
    focused: false,
    soundSelection: 'system',
    questions: [] as UserQuestionRequest[],
    executions: [execution],
  }
  const notifications: { body: string, title: string }[] = []
  const clicks: (() => void)[] = []
  const shows: (() => void)[] = []
  const failures: (() => void)[] = []
  const played: string[] = []
  const openTarget = vi.fn()
  const request = vi.fn(async (method: string) => {
    if (method === 'runs.get')
      return run
    if (method === 'executions.list')
      return state.executions
    if (method === 'questions.list')
      return state.questions
    if (method === 'conversations.get') {
      return {
        buddyId: 'default',
        activeBranchId: run.branchId,
        approvalPolicy: 'policy',
        createdAt: run.startedAt,
        deletedAt: null,
        executionProfile: 'workspace_write',
        id: run.conversationId,
        modelSelection: null,
        spaceId: null,
        title: '整理发布说明',
        updatedAt: run.completedAt,
      }
    }
    throw new Error('Unexpected notification request')
  })
  const service = new DesktopNotificationService({
    createNotification(input) {
      return { onClick: listener => clicks.push(listener), onShow: listener => shows.push(listener), onFailed: listener => failures.push(listener), show: () => notifications.push(input) }
    },
    getSoundSelection: () => state.soundSelection,
    playSound: (isEligible) => {
      if (isEligible())
        played.push(state.soundSelection)
    },
    getLanguage: () => 'zh-CN',
    getSettings: () => state.settings,
    isSupported: () => state.supported,
    openApp: () => { state.appOpened = true },
    isWindowFocused: () => state.focused,
    openTarget,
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
  return { service, state, run, execution, request, notifications, clicks, shows, failures, played, openTarget, event, question, questionEvent }
}

describe('desktopNotificationService', () => {
  it.each(['system', 'bell'])('sends an explicit %s test while task notifications are disabled without changing settings', async (selected) => {
    const f = fixture()
    f.state.soundSelection = selected
    f.state.focused = true
    f.state.settings = { notificationsEnabled: false, subtaskNotificationsEnabled: false, notifyWhenFocused: false, taskbarFlashEnabled: false }
    const before = structuredClone(f.state.settings)
    const result = f.service.test()
    const duplicate = f.service.test()
    expect(f.notifications).toEqual([{
      title: 'Lexora · 测试通知',
      body: '这是一条测试通知，用于确认通知横幅与提示音。',
      ...(selected !== 'system' ? { silent: true } : {}),
    }])
    f.shows.forEach(show => show())
    expect(await result).toBe('shown')
    expect(await duplicate).toBe('shown')
    expect(f.played).toEqual(selected === 'system' ? [] : ['bell'])
    expect(f.state.settings).toEqual(before)
    f.clicks[0]!()
    expect(f.state.appOpened).toBe(true)
  })

  it('reports unsupported and failed native delivery without playing a test sound', async () => {
    const f = fixture()
    f.state.supported = false
    expect(await f.service.test()).toBe('unavailable')
    expect(f.notifications).toEqual([])
    f.state.supported = true
    f.state.soundSelection = 'bell'
    const result = f.service.test()
    f.failures[0]!()
    expect(await result).toBe('failed')
    f.shows.forEach(show => show())
    expect(f.played).toEqual([])
  })

  it('times out an unacknowledged test and rejects late audio while allowing a retry', async () => {
    vi.useFakeTimers()
    try {
      const f = fixture()
      f.state.soundSelection = 'bell'
      const result = f.service.test()
      await vi.advanceTimersByTimeAsync(5000)
      expect(await result).toBe('failed')
      f.shows.forEach(show => show())
      expect(f.played).toEqual([])
      const retry = f.service.test()
      f.shows.slice(2).forEach(show => show())
      expect(await retry).toBe('shown')
      expect(f.played).toEqual(['bell'])
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('silences native audio only for an application sound and plays once after notification display', async () => {
    const f = fixture()
    f.state.soundSelection = 'bell'
    await f.service.handle(f.event())
    expect(f.notifications).toEqual([{ title: '整理发布说明', body: '任务已完成', silent: true }])
    expect(f.played).toEqual([])
    f.shows[0]!()
    f.shows[0]!()
    await f.service.handle(f.event())
    expect(f.played).toEqual(['bell'])
    expect(f.notifications).toHaveLength(1)
  })

  it.each(['master', 'subtask', 'focus', 'selection'])('rechecks %s before delayed sound delivery', async (change) => {
    const f = fixture('npc_child')
    f.state.soundSelection = 'bell'
    await f.service.handle(f.event())
    if (change === 'master')
      f.state.settings.notificationsEnabled = false
    if (change === 'subtask')
      f.state.settings.subtaskNotificationsEnabled = false
    if (change === 'focus')
      f.state.focused = true
    if (change === 'selection')
      f.state.soundSelection = 'drop'
    f.shows[0]!()
    expect(f.played).toEqual([])
    f.clicks[0]!()
    expect(f.openTarget).toHaveBeenCalledWith({ conversationId: f.run.conversationId, runId: f.run.id })
  })

  it('filters events, respects master and foreground settings, and opens a deduplicated root notification when subtasks are disabled', async () => {
    const f = fixture()
    f.state.settings.subtaskNotificationsEnabled = false
    for (const type of ['run.cancelled', 'tool.completed'])
      await f.service.handle(f.event(type))
    expect(f.notifications).toEqual([])
    await Promise.all([f.service.handle(f.event()), f.service.handle(f.event())])
    await f.service.handle(f.event())
    expect(f.notifications).toEqual([{ body: '任务已完成', title: '整理发布说明' }])
    f.clicks[0]!()
    expect(f.openTarget).toHaveBeenCalledWith({ conversationId: f.run.conversationId, runId: f.run.id, reveal: 'result' })
    f.state.focused = true
    f.state.settings.notificationsEnabled = false
    f.state.settings.notifyWhenFocused = true
    for (const type of ['approval.requested', 'run.completed', 'run.failed'])
      await f.service.handle(f.event(type, 9))
    expect(f.notifications).toHaveLength(1)
    f.state.settings.notificationsEnabled = true
    f.state.settings.notifyWhenFocused = false
    for (const type of ['approval.requested', 'run.completed', 'run.failed'])
      await f.service.handle(f.event(type, 9))
    expect(f.notifications).toHaveLength(1)
    f.state.settings.notifyWhenFocused = true
    for (const type of ['approval.requested', 'run.completed', 'run.failed'])
      await f.service.handle(f.event(type, 9))
    expect(f.notifications.slice(1)).toEqual([
      { body: '等待你的确认', title: '整理发布说明' },
      { body: '任务已完成', title: '整理发布说明' },
      { body: '任务失败', title: '整理发布说明' },
    ])
    f.clicks[1]!()
    expect(f.openTarget).toHaveBeenLastCalledWith({ conversationId: f.run.conversationId, runId: f.run.id })
    f.clicks[3]!()
    expect(f.openTarget).toHaveBeenLastCalledWith({ conversationId: f.run.conversationId, runId: f.run.id, reveal: 'result' })
  })

  it.each(['npc_child', 'actor_child'] as const)('identifies %s and independently suppresses its approval, completion and failure notifications', async (kind) => {
    const f = fixture(kind)
    for (const type of ['approval.requested', 'run.completed', 'run.failed'])
      await f.service.handle(f.event(type))
    expect(f.notifications).toEqual([
      { title: '子任务 #2 · 整理发布说明', body: '审查者 · 子任务等待你的确认\n检查发布产物 与升级路径' },
      { title: '子任务 #2 · 整理发布说明', body: '审查者 · 子任务已完成\n检查发布产物 与升级路径' },
      { title: '子任务 #2 · 整理发布说明', body: '审查者 · 子任务失败\n检查发布产物 与升级路径' },
    ])
    f.clicks[0]!()
    expect(f.openTarget).toHaveBeenCalledWith({ conversationId: f.run.conversationId, runId: f.run.id })
    f.state.settings.subtaskNotificationsEnabled = false
    for (const type of ['approval.requested', 'run.completed', 'run.failed'])
      await f.service.handle(f.event(type, 9))
    expect(f.notifications).toHaveLength(3)
  })

  it('rechecks settings and focus after loading notification context', async () => {
    for (const change of ['subtask', 'master', 'focus'] as const) {
      const f = fixture('npc_child')
      const gate = Promise.withResolvers<void>()
      f.request.mockImplementationOnce(async () => {
        await gate.promise
        return f.run
      })
      const handling = f.service.handle(f.event())
      if (change === 'subtask')
        f.state.settings.subtaskNotificationsEnabled = false
      else if (change === 'master')
        f.state.settings.notificationsEnabled = false
      else
        f.state.focused = true
      gate.resolve()
      await handling
      expect(f.notifications).toEqual([])
    }
  })

  it('does not mislabel an unavailable execution and allows retry after a failed context read', async () => {
    const f = fixture('npc_child')
    f.request.mockRejectedValueOnce(new Error('Isolated read failure'))
    await expect(f.service.handle(f.event())).rejects.toThrow('Isolated read failure')
    f.state.executions = []
    await f.service.handle(f.event())
    expect(f.notifications).toEqual([])
    f.state.executions = [f.execution]
    await f.service.handle(f.event())
    expect(f.notifications).toEqual([{ title: '子任务 #2 · 整理发布说明', body: '审查者 · 子任务已完成\n检查发布产物 与升级路径' }])
  })

  it('notifies once for a blocking question, rings after display, and opens the waiting run', async () => {
    const f = fixture('root')
    f.state.soundSelection = 'bell'
    f.state.questions = [f.question()]
    await Promise.all([f.service.handle(f.questionEvent()), f.service.handle(f.questionEvent())])
    expect(f.notifications).toEqual([{ body: '等待你的回答', silent: true, title: '整理发布说明' }])
    expect(f.played).toEqual([])
    f.shows[0]!()
    f.shows[0]!()
    expect(f.played).toEqual(['bell'])
    await f.service.handle(f.questionEvent())
    expect(f.notifications).toHaveLength(1)
    f.clicks[0]!()
    expect(f.openTarget).toHaveBeenCalledWith({ conversationId: f.run.conversationId, runId: f.run.id })
  })

  it('ignores changes that are not a blocking wait and notifies again for the next question request', async () => {
    const f = fixture('root')
    const first = f.question()
    f.state.questions = [first]
    await f.service.handle(f.questionEvent(false))
    await f.service.handle({ method: 'questions.changed', params: { branchId: f.run.branchId, conversationId: f.run.conversationId, runId: f.run.id } })
    expect(f.notifications).toEqual([])
    expect(f.request).not.toHaveBeenCalled()
    await f.service.handle(f.questionEvent())
    expect(f.notifications).toHaveLength(1)
    f.state.questions = [{ ...first, status: 'answered', response: { answers: [{ questionId: 'q1', selectedOptionIds: ['now'], text: '' }] }, resolvedAt: '2026-08-19T08:02:00.000Z' }]
    await f.service.handle(f.questionEvent())
    expect(f.notifications).toHaveLength(1)
    f.state.questions = [f.question({ id: 'question-2', createdAt: '2026-08-19T08:03:00.000Z' })]
    await f.service.handle(f.questionEvent(true, 'question-2'))
    expect(f.notifications).toEqual([
      { body: '等待你的回答', title: '整理发布说明' },
      { body: '等待你的回答', title: '整理发布说明' },
    ])
  })

  it('targets the changed request when several questions are pending for the run', async () => {
    const f = fixture('root')
    f.state.questions = [f.question(), f.question({ id: 'question-2', createdAt: '2026-08-19T08:03:00.000Z' })]
    await f.service.handle(f.questionEvent(true, 'question-2'))
    expect(f.notifications).toHaveLength(1)
    await f.service.handle(f.questionEvent(true, 'question-1'))
    expect(f.notifications).toHaveLength(2)
  })

  it('skips waiting-answer notifications when no pending question or execution belongs to the run', async () => {
    const missingQuestion = fixture('root')
    missingQuestion.state.questions = [missingQuestion.question({ status: 'answered', resolvedAt: '2026-08-19T08:02:00.000Z' })]
    await missingQuestion.service.handle(missingQuestion.questionEvent())
    expect(missingQuestion.notifications).toEqual([])

    const missingExecution = fixture('root')
    missingExecution.state.questions = [missingExecution.question()]
    missingExecution.state.executions = []
    await missingExecution.service.handle(missingExecution.questionEvent())
    expect(missingExecution.notifications).toEqual([])
    await missingExecution.service.handle({ method: 'questions.changed', params: { conversationId: missingExecution.run.conversationId } })
    expect(missingExecution.notifications).toEqual([])
  })

  it.each(['npc_child', 'actor_child'] as const)('labels %s awaiting-answer notifications and honours the subtask switch', async (kind) => {
    const f = fixture(kind)
    f.state.questions = [f.question()]
    await f.service.handle(f.questionEvent())
    expect(f.notifications).toEqual([{ title: '子任务 #2 · 整理发布说明', body: '审查者 · 子任务等待你的回答\n检查发布产物 与升级路径' }])
    f.clicks[0]!()
    expect(f.openTarget).toHaveBeenCalledWith({ conversationId: f.run.conversationId, runId: f.run.id })
    f.state.settings.subtaskNotificationsEnabled = false
    f.state.questions = [f.question({ id: 'question-2' })]
    await f.service.handle(f.questionEvent(true, 'question-2'))
    expect(f.notifications).toHaveLength(1)
  })

  it('suppresses awaiting-answer notifications when master notifications are off and rechecks focus after loading', async () => {
    const off = fixture('root')
    off.state.questions = [off.question()]
    off.state.settings.notificationsEnabled = false
    await off.service.handle(off.questionEvent())
    expect(off.notifications).toEqual([])
    expect(off.request).not.toHaveBeenCalled()

    const focus = fixture('root')
    focus.state.questions = [focus.question()]
    const handling = focus.service.handle(focus.questionEvent())
    focus.state.focused = true
    await handling
    expect(focus.notifications).toEqual([])
    focus.state.settings.notifyWhenFocused = true
    await focus.service.handle(focus.questionEvent())
    expect(focus.notifications).toEqual([{ body: '等待你的回答', title: '整理发布说明' }])
  })
})
