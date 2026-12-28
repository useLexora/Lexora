import { setImmediate } from 'node:timers/promises'
import { ipcRenderer } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DESKTOP_IPC_CHANNELS as channels } from '../../shared/desktopApi'
import { createDesktopApi } from '../desktop'

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events')
  return { ipcRenderer: Object.assign(new EventEmitter(), { invoke: vi.fn(), send: vi.fn() }), webUtils: {} }
})

const invoke = vi.mocked(ipcRenderer.invoke)
const send = vi.mocked(ipcRenderer.send)

function publish(channel: string, data: unknown) {
  ipcRenderer.emit(channel, { privileged: true }, data)
}

afterEach(() => {
  ipcRenderer.removeAllListeners()
  vi.resetAllMocks()
})

describe('desktop preload boundary', () => {
  it('aggregates quit votes and stops acknowledging requests after unsubscribe', async () => {
    const { app } = createDesktopApi()
    const requests: string[] = []
    const stop = app.onBeforeQuit(async (id) => {
      requests.push(id)
      return true
    })
    const removeFailure = app.onBeforeQuit(async () => {
      throw new Error('save failed')
    })
    const cancelled: unknown[] = []
    const stopCancel = app.onQuitPreparationCancelled((...args) => cancelled.push(args))
    publish(channels.appPrepareQuit, { requestId: '' })
    publish(channels.appPrepareQuit, { requestId: 'first' })
    await setImmediate()
    publish(channels.appCancelQuitPreparation, { requestId: 'first' })
    stopCancel()
    removeFailure()
    publish(channels.appPrepareQuit, { requestId: 'retry' })
    await setImmediate()
    stop()
    publish(channels.appPrepareQuit, { requestId: 'late' })
    publish(channels.appCancelQuitPreparation, { requestId: 'late' })
    await setImmediate()
    expect(requests).toEqual(['first', 'retry'])
    expect(cancelled).toEqual([['first']])
    expect(send.mock.calls).toEqual([
      [channels.appPrepareQuitAck, { requestId: 'first', saved: false }],
      [channels.appPrepareQuitAck, { requestId: 'retry', saved: true }],
    ])
  })

  it('validates open requests, acknowledges only requests and releases both target channels', async () => {
    const { app } = createDesktopApi()
    const targets: unknown[] = []
    const stop = app.onOpenTarget(async (...args) => {
      targets.push(args)
      if ('kind' in args[0])
        throw new Error('cannot open')
      return true
    })
    const legacy = { conversationId: 'previous', runId: 'run', reveal: 'result' }
    publish(channels.appOpenTarget, legacy)
    expect(() => publish(channels.appOpenTargetRequest, { requestId: 'invalid', intent: { kind: 'tasks' } })).toThrow()
    const requestId = 'ca36a1e9-e150-43cf-b71d-8005357d8b0a'
    publish(channels.appOpenTargetRequest, { requestId, intent: { kind: 'tasks', conversationId: 'current' } })
    await setImmediate()
    const next = 'a4ca2046-0107-4a0f-89df-68cd1d023288'
    publish(channels.appOpenTargetRequest, { requestId: next, intent: { kind: 'settings' } })
    await setImmediate()
    stop()
    publish(channels.appOpenTarget, legacy)
    publish(channels.appOpenTargetRequest, { requestId, intent: { kind: 'tasks' } })
    await setImmediate()
    expect(targets).toEqual([[legacy], [{ conversationId: 'current' }], [{ kind: 'settings' }]])
    expect(send.mock.calls).toEqual([
      [channels.appOpenTargetAck, { requestId, opened: true }],
      [channels.appOpenTargetAck, { requestId: next, opened: false }],
    ])
  })

  it('isolates concurrent SSH import progress and removes listeners after success or rejection', async () => {
    const { ssh } = createDesktopApi().app
    const events: unknown[] = []
    const failure = new Error('import failed')
    invoke.mockResolvedValueOnce({ status: 'canceled' }).mockRejectedValueOnce(failure)
    const first = ssh.importHost('one', 'a', state => events.push(['a', state]))
    const second = ssh.importHost('two', 'b', state => events.push(['b', state]))
    publish(channels.sshImportProgress, { id: 'b', state: { stage: 'checking' } })
    publish(channels.sshImportProgress, { id: 'a', state: { stage: 'saving' } })
    await expect(first).resolves.toEqual({ status: 'canceled' })
    await expect(second).rejects.toBe(failure)
    publish(channels.sshImportProgress, { id: 'a', state: { stage: 'verifying' } })
    publish(channels.sshImportProgress, { id: 'b', state: { stage: 'verifying' } })
    expect(events).toEqual([['b', { stage: 'checking' }], ['a', { stage: 'saving' }]])
  })

  it('ignores unrelated runtime progress and stops delivering progress after failure', async () => {
    const { workspaceRuntime } = createDesktopApi().app
    const action = { type: 'download', target: 'linux-x64' } as const
    const failure = new Error('download failed')
    invoke.mockRejectedValueOnce(failure)
    const progress: number[] = []
    const pending = workspaceRuntime.manage(action, percent => progress.push(percent))
    const id = invoke.mock.lastCall?.[2]
    publish(channels.workspaceRuntimeProgress, { id: 'other', percent: 2 })
    publish(channels.workspaceRuntimeProgress, { id, percent: 30 })
    await expect(pending).rejects.toBe(failure)
    publish(channels.workspaceRuntimeProgress, { id, percent: 100 })
    expect(progress).toEqual([30])
  })

  it('blocks invalid drag modes and strips privileged window and context target fields', async () => {
    const { contentWindows, contextPanel } = createDesktopApi()
    const geometry = { width: 160, height: 90, grabX: 2, grabY: 3 }
    await expect(contentWindows.beginDragPreview(geometry, 'unsupported' as never)).resolves.toBeNull()
    expect(invoke).not.toHaveBeenCalled()

    const options = { inactive: true, webPreferences: { nodeIntegration: true } }
    await contentWindows.reserve('task', undefined, options)
    expect(invoke.mock.lastCall?.at(-1)).not.toHaveProperty('webPreferences')

    const target = { kind: 'browser' as const, source: { conversationId: 'task', runId: 'run' }, sessionToken: 'private' }
    await contextPanel.execute({ action: 'open', target })
    expect(invoke.mock.lastCall?.at(-1)?.target).not.toHaveProperty('sessionToken')
  })
})
