import type { DesktopTerminalApi } from '@buddy-shared/terminal/desktopTerminal'
import type { ContentWindow } from '@/platform/desktop/contentWindows'
import { expect, it, vi } from 'vitest'
import { effectScope, ref } from 'vue'
import { useDeviceTerminalWindows } from '../useDeviceTerminalWindows'

const sshTarget = { kind: 'ssh', alias: 'home', binding: 'a'.repeat(64) } as const

function fixture() {
  const closeRequests = new Set<(entry: ContentWindow) => boolean | Promise<boolean> | undefined>()
  const closings = new Set<(entry: ContentWindow) => void>()
  const entries = new Map<string, ContentWindow>()
  const host = {
    open: vi.fn(async (kind: ContentWindow['kind'], _title: string, id = crypto.randomUUID()) => {
      const entry = { id, kind, nativeName: `native-${id}`, window: { closed: false } as Window, root: {} as HTMLElement, overlay: {} as HTMLElement }
      entries.set(id, entry)
      return entry
    }),
    focus: vi.fn(),
    close: vi.fn((id: string) => {
      entries.delete(id)
    }),
    setTitle: vi.fn(),
    onCloseRequest: (listener: (entry: ContentWindow) => boolean | Promise<boolean> | undefined) => {
      closeRequests.add(listener)
      return () => closeRequests.delete(listener)
    },
    onClosing: (listener: (entry: ContentWindow) => void) => {
      closings.add(listener)
      return () => closings.delete(listener)
    },
  }
  const api: DesktopTerminalApi = {
    create: vi.fn(async () => ({ id: 'session-1', cwd: '/home/dev' })),
    snapshot: vi.fn(async () => ({ seq: 1, cols: 80, rows: 24, data: '', exitCode: null })),
    write: vi.fn(async () => {}),
    resize: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    onEvent: vi.fn(() => () => {}),
  }
  const onError = vi.fn()
  const confirmClose = vi.fn(async () => true)
  const scope = effectScope()
  const windows = scope.run(() => useDeviceTerminalWindows({
    api,
    host,
    language: ref('zh-CN'),
    onError,
    confirmClose,
  }))!
  const requestClose = async (entry: ContentWindow) => {
    for (const listener of closeRequests) {
      const result = listener(entry)
      if (result !== undefined)
        return await result
    }
    return undefined
  }
  return { scope, windows, host, api, onError, confirmClose, requestClose, entries, closings }
}

it('opens an independent terminal window, confirms closing active sessions, and restarts into a new session', async () => {
  const f = fixture()
  try {
    expect(await f.windows.open({ target: sshTarget, title: 'home' })).toBe('opened')
    expect(f.windows.sessions.value).toHaveLength(1)
    const item = f.windows.sessions.value[0]!
    expect(f.host.open).toHaveBeenCalledWith('terminal', 'home · /home/dev', item.windowId)
    expect(f.host.focus).toHaveBeenCalledWith(item.windowId)

    vi.mocked(f.api.create).mockResolvedValueOnce({ id: 'session-2', cwd: '/home/dev' })
    await f.windows.restart(item.windowId)
    expect(f.windows.sessions.value[0]?.sessionId).toBe('session-2')
    expect(f.api.close).toHaveBeenCalledWith('session-1')

    f.confirmClose.mockResolvedValueOnce(false)
    expect(await f.requestClose(item.entry)).toBe(false)
    expect(f.windows.sessions.value).toHaveLength(1)

    f.confirmClose.mockResolvedValueOnce(true)
    expect(await f.requestClose(item.entry)).toBe(true)
    expect(f.windows.sessions.value).toHaveLength(0)
    expect(f.api.close).toHaveBeenCalledWith('session-2')
  }
  finally {
    f.scope.stop()
  }
})

it('keeps the old session when restarting a host whose alias has been reimported', async () => {
  const f = fixture()
  try {
    await f.windows.open({ target: sshTarget, title: 'home' })
    const item = f.windows.sessions.value[0]!
    vi.mocked(f.api.create).mockResolvedValueOnce({ error: 'sshIdentity' })
    await f.windows.restart(item.windowId)
    expect(f.api.create).toHaveBeenLastCalledWith(sshTarget)
    expect(f.windows.sessions.value).toEqual([item])
    expect(f.onError).toHaveBeenCalledOnce()
    expect(f.api.close).not.toHaveBeenCalled()
  }
  finally {
    f.scope.stop()
  }
})

it('keeps a session open when its status cannot be read and confirms it on retry', async () => {
  const f = fixture()
  try {
    await f.windows.open({ target: { kind: 'local' }, title: 'Local' })
    const item = f.windows.sessions.value[0]!
    vi.mocked(f.api.snapshot).mockRejectedValueOnce(new Error('IPC_FAILED'))
    expect(await f.requestClose(item.entry)).toBe(false)
    expect(f.windows.sessions.value).toEqual([item])
    expect(f.onError).toHaveBeenCalledOnce()
    expect(f.api.close).not.toHaveBeenCalled()
    expect(await f.requestClose(item.entry)).toBe(true)
    expect(f.confirmClose).toHaveBeenCalledOnce()
    expect(f.windows.sessions.value).toHaveLength(0)
  }
  finally {
    f.scope.stop()
  }
})

it('does not apply the old session close request to a restarted terminal', async () => {
  const f = fixture()
  try {
    await f.windows.open({ target: { kind: 'local' }, title: 'Local' })
    const item = f.windows.sessions.value[0]!
    const pending = Promise.withResolvers<boolean>()
    f.confirmClose.mockReturnValueOnce(pending.promise)
    const closing = f.requestClose(item.entry)
    await Promise.resolve()
    vi.mocked(f.api.create).mockResolvedValueOnce({ id: 'session-2', cwd: '/home/dev' })
    await f.windows.restart(item.windowId)
    pending.resolve(true)
    expect(await closing).toBe(false)
    expect(f.windows.sessions.value[0]?.sessionId).toBe('session-2')
    expect(f.api.close).not.toHaveBeenCalledWith('session-2')
  }
  finally {
    f.scope.stop()
  }
})

it('defers password and WSL runtime prerequisites without opening an empty window', async () => {
  const f = fixture()
  try {
    vi.mocked(f.api.create).mockResolvedValueOnce({ error: 'sshPasswordRequired' })
    expect(await f.windows.open({ target: { ...sshTarget, alias: 'manual:00000000-0000-4000-8000-000000000001' }, title: 'prod' })).toBe('passwordRequired')

    vi.mocked(f.api.create).mockResolvedValueOnce({ error: 'wslRuntime' })
    expect(await f.windows.open({ target: { kind: 'wsl', distributionId: '00000000-0000-4000-8000-000000000002' }, title: 'Ubuntu' })).toBe('wslRuntime')

    expect(f.host.open).not.toHaveBeenCalled()
    expect(f.onError).not.toHaveBeenCalled()
  }
  finally {
    f.scope.stop()
  }
})

it('closes the PTY if opening the content window fails and ignores non-terminal window close requests', async () => {
  const f = fixture()
  try {
    f.host.open.mockRejectedValueOnce(new Error('CONTENT_WINDOW_UNAVAILABLE'))
    expect(await f.windows.open({ target: { kind: 'local' }, title: 'Local' })).toBe('failed')
    expect(f.api.close).toHaveBeenCalledWith('session-1')
    expect(f.onError).toHaveBeenCalledOnce()

    const taskEntry = { id: 'task-win', kind: 'task', nativeName: 'native-task', window: { closed: false } as Window, root: {} as HTMLElement, overlay: {} as HTMLElement } as ContentWindow
    expect(await f.requestClose(taskEntry)).toBeUndefined()
  }
  finally {
    f.scope.stop()
  }
})
