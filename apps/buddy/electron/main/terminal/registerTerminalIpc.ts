import type { BrowserWindow, WebContents } from 'electron'
import type { SshWorkspace } from '../../../shared/spaces/linuxWorkspace'
import type { DesktopTerminalApi, TerminalPresentation, TerminalTarget } from '../../../shared/terminal/desktopTerminal'
import type { TerminalAgentHost, TerminalAgentRequest } from '../../../shared/terminal/terminalAgent'
import type { TerminalLaunchTarget } from '../../../shared/terminal/terminalLaunch'
import { ipcMain } from 'electron'
import { isTerminalReply, TERMINAL_CHANNEL, TERMINAL_EVENT, TERMINAL_PRESENT, terminalRequestSchema } from '../../../shared/terminal/desktopTerminal'
import { assertTrustedSender } from '../ipc'
import { AgentTerminal, terminalWorkspaceKey } from './agentTerminal'
import { launchTerminal, terminalLaunchFailure } from './launchTerminal'

interface TerminalOwner {
  sessions: Map<string, AgentTerminal>
  controller: AbortController
  pending: Set<{ target: TerminalTarget, disconnect?: AbortController }>
}

export function registerTerminalIpc(options: {
  getWindow: () => BrowserWindow | null
  executable: () => string
  authorizeSsh: (workspace: SshWorkspace) => Promise<void>
  resolveLaunch: (target: TerminalTarget, window: BrowserWindow, signal: AbortSignal) => Promise<TerminalLaunchTarget | null>
}) {
  const owners = new Map<WebContents, TerminalOwner>()
  const disconnectedAt = new Map<string, number>()
  let revision = 0

  async function release(owner: WebContents) {
    const entry = owners.get(owner)
    if (!entry)
      return
    owners.delete(owner)
    entry.controller.abort()
    await Promise.all([...entry.sessions.values()].map(({ session }) => session.close()))
  }

  function ownerFor(owner: WebContents): TerminalOwner {
    let entry = owners.get(owner)
    if (!entry) {
      entry = { sessions: new Map(), controller: new AbortController(), pending: new Set() }
      owners.set(owner, entry)
      owner.once('destroyed', () => void release(owner))
    }
    return entry
  }

  async function create(window: BrowserWindow, owner: WebContents, target: TerminalTarget, agent?: TerminalAgentRequest['owner'], cancel?: AbortSignal): ReturnType<DesktopTerminalApi['create']> {
    const frame = owner.mainFrame
    const { sessions, controller, pending } = ownerFor(owner)
    if (sessions.size + pending.size >= 16)
      return { error: 'limit' }
    const disconnect = target.kind === 'ssh' ? new AbortController() : undefined
    const signal = AbortSignal.any([controller.signal, ...cancel ? [cancel] : [], ...disconnect ? [disconnect.signal] : []])
    const current = () => !controller.signal.aborted && !owner.isDestroyed() && owner.mainFrame === frame && options.getWindow()?.webContents === owner
    const startedAt = revision
    const disconnected = (launch: TerminalLaunchTarget) => launch.kind === 'ssh' && (disconnectedAt.get(launch.workspace.alias) ?? 0) > startedAt
    const request = { target, disconnect }
    let resolved: [TerminalLaunchTarget | null, typeof import('./DesktopTerminalSession')]
    pending.add(request)
    try {
      resolved = await Promise.all([
        options.resolveLaunch(target, window, signal),
        import('./DesktopTerminalSession'),
      ])
      const [launch] = resolved
      if (agent && launch && terminalWorkspaceKey(launch) !== agent.workspaceKey)
        return { error: 'directory' }
      if (launch?.kind === 'ssh' && current() && !signal.aborted && !disconnected(launch))
        await options.authorizeSsh(launch.workspace)
    }
    finally {
      pending.delete(request)
    }
    const [launch, { DesktopTerminalSession }] = resolved
    if (!launch || !current() || signal.aborted)
      return null
    if (disconnected(launch))
      return { error: 'sshDisabled' }
    const terminal = launchTerminal(launch, options.executable)
    const session = new DesktopTerminalSession(terminal.child, (message) => {
      const entry = sessions.get(message.id)
      if (entry && current()) {
        entry.changed()
        owner.send(TERMINAL_EVENT, message)
      }
    }, terminal.startTimeoutMs)
    sessions.set(session.id, new AgentTerminal(session, launch, request.target, agent))
    const stop = () => void session.close()
    signal.addEventListener('abort', stop, { once: true })
    try {
      await session.ready
      signal.throwIfAborted()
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
    finally {
      signal.removeEventListener('abort', stop)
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
    const entry = sessions?.get(input.id)
    switch (input.action) {
      case 'snapshot': return entry?.session.snapshot() ?? null
      case 'close':
        entry?.detach()
        sessions?.delete(input.id)
        await entry?.session.close()
        return
      case 'write':
      case 'resize':
        if (!entry)
          throw new Error('TERMINAL_ENDED')
        if (input.action === 'resize')
          return entry.session.resize(input.cols, input.rows)
        if (!isTerminalReply(input.data))
          entry.takeOver()
        return entry.session.write(input.data)
    }
  })

  const agent: TerminalAgentHost = async ({ owner, command }, cancel) => {
    const window = options.getWindow()
    if (!window || window.webContents.isDestroyed())
      return { error: 'TERMINAL_DESKTOP_UNAVAILABLE' }
    const contents = window.webContents
    const { sessions, controller } = ownerFor(contents)
    const signal = cancel ? AbortSignal.any([controller.signal, cancel]) : controller.signal
    signal.throwIfAborted()
    if (command.action === 'finish') {
      for (const entry of sessions.values())
        entry.finish(owner)
      return { status: 'finished' }
    }
    if (command.action === 'list') {
      return { sessions: [...sessions.values()].filter(entry => entry.visible(owner)).map(entry => entry.summary(owner)) }
    }
    let entry: AgentTerminal | undefined
    if (command.action === 'open') {
      const target = { kind: 'conversation', id: owner.conversationId } as const
      const result = await create(window, contents, target, owner, signal).catch(error => ({ error: terminalLaunchFailure(error) }))
      if (!result || 'error' in result)
        return { error: result?.error ?? 'TERMINAL_START_FAILED' }
      entry = sessions.get(result.id)
    }
    else if ('sessionId' in command) {
      entry = sessions.get(command.sessionId)
    }
    if (!entry?.visible(owner))
      return { error: 'TERMINAL_NOT_FOUND' }
    const { session: { id }, cwd } = entry
    const present = (action: TerminalPresentation['action']) => {
      contents.send(TERMINAL_PRESENT, { action, id, cwd, conversationId: owner.conversationId } satisfies TerminalPresentation)
      if (action === 'close') {
        entry.detach()
        sessions.delete(id)
      }
    }
    if (command.action === 'open')
      present('show')
    return entry.interact(owner, command, signal, present)
  }

  return {
    agent,
    adoptDraft(draftId: string, conversationId: string) {
      for (const { sessions, pending } of owners.values()) {
        for (const item of [...sessions.values(), ...pending]) {
          if (item.target.kind === 'draft' && item.target.id === draftId)
            item.target = { kind: 'conversation', id: conversationId }
        }
      }
    },
    async disconnectSsh(alias: string) {
      disconnectedAt.set(alias, ++revision)
      const stops = []
      for (const { sessions, pending } of owners.values()) {
        for (const request of pending) {
          if (request.target.kind === 'ssh' && request.target.alias === alias)
            request.disconnect?.abort(new Error('SSH_HOST_DISABLED'))
        }
        for (const entry of sessions.values()) {
          if (entry.sshAlias === alias) {
            entry.detach()
            stops.push(entry.session.close())
          }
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
