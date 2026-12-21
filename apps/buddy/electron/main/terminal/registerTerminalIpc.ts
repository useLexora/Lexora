import type { BrowserWindow, WebContents } from 'electron'
import type { SshWorkspace } from '../../../shared/spaces/linuxWorkspace'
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
  authorizeSsh: (workspace: SshWorkspace) => Promise<void>
  resolveLaunch: (target: TerminalTarget, window: BrowserWindow, signal: AbortSignal) => Promise<TerminalLaunchTarget | null>
}) {
  const owners = new Map<WebContents, TerminalOwner>()
  const sshAliases = new WeakMap<DesktopTerminalSession, string>()
  const disconnectedAt = new Map<string, number>()
  let revision = 0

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
    const startedAt = revision
    const disconnected = (launch: TerminalLaunchTarget) => launch.kind === 'ssh' && (disconnectedAt.get(launch.workspace.alias) ?? 0) > startedAt
    let resolved: [TerminalLaunchTarget | null, typeof import('./DesktopTerminalSession')]
    entry.pending++
    try {
      resolved = await Promise.all([
        options.resolveLaunch(target, window, signal),
        import('./DesktopTerminalSession'),
      ])
      const [launch] = resolved
      if (launch?.kind === 'ssh' && current() && !disconnected(launch))
        await options.authorizeSsh(launch.workspace)
    }
    finally {
      entry.pending--
    }
    const [launch, { DesktopTerminalSession }] = resolved
    if (!launch || !current())
      return null
    if (disconnected(launch))
      return { error: 'sshDisabled' }
    const terminal = launchTerminal(launch, options.executable)
    const session = new DesktopTerminalSession(terminal.child, (message) => {
      if (current() && sessions.has(message.id))
        owner.send(TERMINAL_EVENT, message)
    }, terminal.startTimeoutMs)
    if (launch.kind === 'ssh')
      sshAliases.set(session, launch.workspace.alias)
    sessions.set(session.id, session)
    try {
      await session.ready
      if (disconnected(launch))
        throw new Error('SSH_HOST_DISABLED')
      if (!current())
        throw new Error('TERMINAL_WINDOW_CLOSED')
      return { id: session.id, cwd: launch.cwd }
    }
    catch (error) {
      sessions.delete(session.id)
      await session.close()
      if (!current())
        return null
      return { error: disconnected(launch) ? 'sshDisabled' : terminal.failure(error) }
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

  return {
    async disconnectSsh(alias: string) {
      disconnectedAt.set(alias, ++revision)
      const stops = []
      for (const { sessions } of owners.values()) {
        for (const session of sessions.values()) {
          if (sshAliases.get(session) === alias)
            stops.push(session.close())
        }
      }
      await Promise.allSettled(stops)
    },
    async dispose() {
      ipcMain.removeHandler(TERMINAL_CHANNEL)
      await Promise.all([...owners.keys()].map(release))
    },
  }
}
