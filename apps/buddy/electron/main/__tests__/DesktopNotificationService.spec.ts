import type { DesktopNotificationServiceOptions } from '../DesktopNotificationService'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { DesktopNotificationService } from '../DesktopNotificationService'

function fixture(kind: 'root' | 'actor_child' | 'npc_child' = 'root') {
  const run = { id: 'run-1', conversationId: 'conversation-1' }
  function context(type = 'run.completed') {
    const target = { runId: run.id, conversationId: run.conversationId, title: '整理发布说明', kind }
    return kind === 'root'
      ? { ...target, revealResult: type !== 'approval.requested' }
      : { ...target, buddyName: '审查者', ordinal: 2, task: '检查发布产物\n  与升级路径' }
  }
  const state = {
    supported: true,
    appOpened: false,
    settings: { notificationsEnabled: true, subtaskNotificationsEnabled: true, notifyWhenFocused: false },
    focused: false,
    soundSelection: 'system',
    available: true,
    throwOnShow: false,
  }
  const notifications: { body: string, title: string }[] = []
  const clicks: (() => void)[] = []
  const shows: (() => void)[] = []
  const failures: (() => void)[] = []
  const played: string[] = []
  const openTarget = vi.fn()
  const request = vi.fn<DesktopNotificationServiceOptions['request']>(async (_method, input) => state.available ? context(input.type) : null)
  const close = vi.fn()
  const service = new DesktopNotificationService({
    createNotification(input) {
      return {
        onClick: listener => clicks.push(listener),
        onShow: listener => shows.push(listener),
        onFailed: listener => failures.push(listener),
        show: () => {
          if (state.throwOnShow)
            throw new Error('Native failure')
          notifications.push(input)
        },
        close,
      }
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
  onTestFinished(() => service.dispose())
  const event = (type = 'run.completed', sequence = 8, id = 'approval-1') => ({
    method: 'run.event',
    params: { createdAt: new Date().toISOString(), payload: type.startsWith('approval.') ? { id } : {}, runId: run.id, sequence, type },
  })
  return { service, state, run, context, request, notifications, clicks, shows, failures, played, openTarget, event, close }
}

describe('desktopNotificationService', () => {
  it.each(['system', 'bell'])('sends an explicit %s test while task notifications are disabled without changing settings', async (selected) => {
    const f = fixture()
    f.state.soundSelection = selected
    f.state.focused = true
    f.state.settings = { notificationsEnabled: false, subtaskNotificationsEnabled: false, notifyWhenFocused: false }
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
      f.shows[1]!()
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
    for (const type of ['approval.requested', 'run.completed', 'run.failed']) {
      await f.service.handle(f.event(type, 9))
      f.shows.at(-1)!()
    }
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
    for (const type of ['approval.requested', 'run.completed', 'run.failed']) {
      await f.service.handle(f.event(type))
      f.shows.at(-1)!()
    }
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
        return f.context()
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

  it('reads one narrow context only for an eligible, fresh, non-duplicate event', async () => {
    const f = fixture()
    f.state.settings.subtaskNotificationsEnabled = false
    const event = f.event()
    f.state.supported = false
    await f.service.handle(event)
    f.state.supported = true
    await f.service.handle(f.event('run.started'))
    await f.service.handle({ ...event, params: { ...event.params, createdAt: new Date(Date.now() - 120_000).toISOString() } })
    f.state.settings.notificationsEnabled = false
    await f.service.handle(event)
    f.state.settings.notificationsEnabled = true
    expect(f.request).not.toHaveBeenCalled()
    await Promise.all([f.service.handle(event), f.service.handle(event)])
    await f.service.handle(event)
    f.shows[0]!()
    f.service.disconnect()
    await f.service.handle(event)
    expect(f.request).toHaveBeenCalledExactlyOnceWith('notifications.desktopContext', {
      runId: f.run.id,
      sequence: 8,
      type: 'run.completed',
      createdAt: event.params.createdAt,
      includeSubtasks: false,
    }, expect.objectContaining({ signal: expect.any(AbortSignal) }))
    expect(f.notifications).toHaveLength(1)
  })

  it('unlocks only a failed attempt and ignores its late show and click after a retry', async () => {
    const f = fixture()
    const event = f.event()
    f.state.soundSelection = 'bell'
    await f.service.handle(event)
    f.failures[0]!()
    await f.service.handle(event)
    f.shows[0]!()
    f.clicks[0]!()
    expect(f.openTarget).not.toHaveBeenCalled()
    expect(f.played).toEqual([])
    f.shows[1]!()
    f.failures[1]!()
    await f.service.handle(event)
    expect(f.played).toEqual(['bell'])
    expect(f.notifications).toHaveLength(2)
  })

  it('does not replay an unconfirmed banner after a timeout or play late audio', async () => {
    vi.useFakeTimers()
    try {
      const f = fixture()
      const event = f.event()
      f.state.soundSelection = 'bell'
      await f.service.handle(event)
      await vi.advanceTimersByTimeAsync(5000)
      f.shows[0]!()
      await f.service.handle(event)
      expect(f.notifications).toHaveLength(1)
      expect(f.close).toHaveBeenCalledOnce()
      expect(f.played).toEqual([])
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('rejects context responses arriving after an approval resolution or a runtime disconnect', async () => {
    for (const cause of ['resolved', 'disconnected']) {
      const f = fixture()
      const gate = Promise.withResolvers<unknown>()
      f.request.mockReturnValueOnce(gate.promise)
      const loading = f.service.handle(f.event('approval.requested'))
      await f.service.handle(f.event('approval.resolved', 9, 'different'))
      const signal = f.request.mock.calls[0]![2].signal
      expect(signal.aborted).toBe(false)
      if (cause === 'resolved')
        await f.service.handle(f.event('approval.resolved', 10))
      else
        f.service.disconnect()
      expect(signal.aborted).toBe(true)
      gate.resolve(f.context('approval.requested'))
      await loading
      expect(f.notifications).toEqual([])
      await f.service.handle(f.event('run.completed', 11))
      expect(f.notifications).toHaveLength(1)
    }
  })

  it('cancels a pending native approval when the run closes and ignores late callbacks after disposal', async () => {
    const f = fixture()
    f.state.soundSelection = 'bell'
    await f.service.handle(f.event('approval.requested'))
    await f.service.handle(f.event('run.completed', 9))
    expect(f.close).toHaveBeenCalledOnce()
    f.service.dispose()
    expect(f.close).toHaveBeenCalledTimes(2)
    f.shows.forEach(show => show())
    f.clicks.forEach(click => click())
    expect(f.played).toEqual([])
    expect(f.openTarget).not.toHaveBeenCalled()
    await f.service.handle(f.event('run.completed', 10))
    expect(f.notifications).toHaveLength(2)
  })

  it('bounds the recent window while retaining the newest shown events', async () => {
    const f = fixture()
    const first = f.event('run.completed', 1)
    for (let sequence = 1; sequence <= 1100; sequence++) {
      await f.service.handle(f.event('run.completed', sequence))
      f.shows.at(-1)!()
    }
    await f.service.handle(f.event('run.completed', 1100))
    expect(f.notifications).toHaveLength(1100)
    await f.service.handle(first)
    expect(f.notifications).toHaveLength(1101)
  })

  it('does not mislabel an unavailable execution and allows retry after a failed context read', async () => {
    const f = fixture('npc_child')
    f.request.mockRejectedValueOnce(new Error('Isolated read failure'))
    await expect(f.service.handle(f.event())).rejects.toThrow('Isolated read failure')
    f.state.available = false
    await f.service.handle(f.event())
    expect(f.notifications).toEqual([])
    f.state.available = true
    await f.service.handle(f.event())
    expect(f.notifications).toEqual([{ title: '子任务 #2 · 整理发布说明', body: '审查者 · 子任务已完成\n检查发布产物 与升级路径' }])
  })
})

describe('extension native notifications', () => {
  const input = { title: '工具 · 任务', body: '已完成' }

  it('uses master, foreground and platform checks without consulting task context or the subtask preference', async () => {
    const f = fixture()
    const show = () => f.service.showExtension(input, new AbortController().signal, () => true)
    f.state.settings.notificationsEnabled = false
    expect(await show()).toBe(false)
    f.state.settings.notificationsEnabled = true
    f.state.supported = false
    expect(await show()).toBe(false)
    f.state.supported = true
    f.state.focused = true
    expect(await show()).toBe(false)
    f.state.settings.notifyWhenFocused = true
    f.state.settings.subtaskNotificationsEnabled = false
    const pending = show()
    expect(f.notifications).toEqual([input])
    f.shows[0]!()
    expect(await pending).toBe(true)
    expect(f.played).toEqual([])
    expect(f.clicks).toEqual([])
    expect(f.request).not.toHaveBeenCalled()
  })

  it('acknowledges only the native show and plays the selected sound once', async () => {
    const f = fixture()
    f.state.soundSelection = 'bell'
    const pending = f.service.showExtension(input, new AbortController().signal, () => true)
    expect(f.notifications).toEqual([{ ...input, silent: true }])
    expect(f.played).toEqual([])
    f.shows[0]!()
    f.shows[0]!()
    expect(await pending).toBe(true)
    expect(f.played).toEqual(['bell'])
  })

  it.each(['failed', 'throw', 'aborted', 'revoked', 'disposed', 'timeout'])('returns false and silences late native events when %s', async (cause) => {
    vi.useFakeTimers()
    try {
      const f = fixture()
      f.state.soundSelection = 'bell'
      f.state.throwOnShow = cause === 'throw'
      const controller = new AbortController()
      let current = true
      const show = () => f.service.showExtension(input, controller.signal, () => current)
      const pending = show()
      if (cause === 'failed')
        f.failures[0]!()
      if (cause === 'aborted')
        controller.abort()
      if (cause === 'revoked') {
        current = false
        f.shows[0]!()
        expect(await show()).toBe(false)
        expect(f.notifications).toHaveLength(1)
      }
      if (cause === 'disposed')
        f.service.dispose()
      if (cause === 'timeout')
        await vi.advanceTimersByTimeAsync(5000)
      expect(await pending).toBe(false)
      f.shows[0]!()
      expect(f.played).toEqual([])
      expect(vi.getTimerCount()).toBe(0)
    }
    finally {
      vi.useRealTimers()
    }
  })
})
