import type { BrowserWindow, WebContents } from 'electron'
import type { DesktopTerminalApi, TerminalTarget } from '../../../shared/terminal/desktopTerminal'
import type { TerminalLaunchTarget } from '../../../shared/terminal/terminalLaunch'
import type { DesktopTerminalSession } from './DesktopTerminalSession'
import { ipcMain } from 'electron'
import { TERMINAL_CHANNEL, TERMINAL_EVENT, terminalRequestSchema } from '../../../shared/terminal/desktopTerminal'
import { assertTrustedSender } from '../ipc'
import { launchTerminal, terminalLaunchFailure } from './launchTerminal'

interface TerminalOwner {
  sessions: Map<string, DesktopTerminalSession>
  controller: AbortController
  pending: number
}

export function registerTerminalIpc(options: {
  getWindow: () => BrowserWindow | null
  executable: () => string
  resolveLaunch: (target: TerminalTarget, window: BrowserWindow, signal: AbortSignal) => Promise<TerminalLaunchTarget | null>
}) {
  const owners = new Map<WebContents, TerminalOwner>()

  async function release(owner: WebContents) {
    const entry = owners.get(owner)
    if (!entry)
      return
    owners.delete(owner)
    entry.controller.abort()
    await Promise.all([...entry.sessions.values()].map(session => session.close()))
  }

  function ownerFor(owner: WebContents): TerminalOwner {
    let entry = owners.get(owner)
    if (!entry) {
      entry = { sessions: new Map(), controller: new AbortController(), pending: 0 }
      owners.set(owner, entry)
      owner.once('destroyed', () => void release(owner))
    }
    return entry
  }

  async function create(window: BrowserWindow, owner: WebContents, target: TerminalTarget): ReturnType<DesktopTerminalApi['create']> {
    const frame = owner.mainFrame
    const entry = ownerFor(owner)
    const { sessions, controller: { signal } } = entry
    if (sessions.size + entry.pending >= 16)
      return { error: 'limit' }
    const current = () => !signal.aborted && !owner.isDestroyed() && owner.mainFrame === frame && options.getWindow()?.webContents === owner
    entry.pending++
    const [launch, { DesktopTerminalSession }] = await Promise.all([
      options.resolveLaunch(target, window, signal),
      import('./DesktopTerminalSession'),
    ]).finally(() => { entry.pending-- })
    if (!launch || !current())
      return null
    const terminal = launchTerminal(launch, options.executable)
    const session = new DesktopTerminalSession(terminal.child, (message) => {
      if (current() && sessions.has(message.id))
        owner.send(TERMINAL_EVENT, message)
    }, terminal.startTimeoutMs)
    sessions.set(session.id, session)
    try {
      await session.ready
      if (!current())
        throw new Error('TERMINAL_WINDOW_CLOSED')
      return { id: session.id, cwd: launch.cwd }
    }
    catch (error) {
      sessions.delete(session.id)
      await session.close()
      return current() ? { error: terminal.failure(error) } : null
    }
  }

  ipcMain.handle(TERMINAL_CHANNEL, async (event, raw: unknown) => {
    const window = options.getWindow()
    assertTrustedSender(event, window)
    const input = terminalRequestSchema.parse(raw)
    const owner = event.sender
    if (input.action === 'create') {
      try {
        return await create(window!, owner, input.target)
      }
      catch (error) {
        return { error: terminalLaunchFailure(error) }
      }
    }
    const sessions = owners.get(owner)?.sessions
    const session = sessions?.get(input.id)
    switch (input.action) {
      case 'snapshot': return session?.snapshot() ?? null
      case 'close':
        await session?.close()
        sessions?.delete(input.id)
        return
      case 'write':
      case 'resize':
        if (!session)
          throw new Error('TERMINAL_ENDED')
        return input.action === 'write' ? session.write(input.data) : session.resize(input.cols, input.rows)
    }
  })

  return async () => {
    ipcMain.removeHandler(TERMINAL_CHANNEL)
    await Promise.all([...owners.keys()].map(release))
  }
}
