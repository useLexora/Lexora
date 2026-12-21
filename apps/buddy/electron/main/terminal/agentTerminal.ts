import type { TerminalTarget } from '../../../shared/terminal/desktopTerminal'
import type { TerminalAgentRequest, TerminalAgentResult } from '../../../shared/terminal/terminalAgent'
import type { TerminalLaunchTarget } from '../../../shared/terminal/terminalLaunch'
import type { DesktopTerminalSession } from './DesktopTerminalSession'
import { EventEmitter, once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { linuxWorkspaceKey } from '../../../shared/spaces/linuxWorkspace'
import { terminalKeys } from '../../../shared/terminal/terminalAgent'

type Owner = TerminalAgentRequest['owner']
type Command = TerminalAgentRequest['command']
type Session = Pick<DesktopTerminalSession, 'id' | 'readScreen' | 'exitCode' | 'seq' | 'write' | 'close' | 'snapshot' | 'resize'>

export function terminalWorkspaceKey(target: TerminalLaunchTarget) {
  return target.kind === 'local' ? null : linuxWorkspaceKey(target.workspace)
}

export class AgentTerminal {
  readonly #events = new EventEmitter()
  readonly #workspaceKey: string | null
  readonly kind: TerminalLaunchTarget['kind']
  readonly cwd: string
  readonly session: Session
  #creator?: Owner
  #claim?: Owner
  readonly sshAlias?: string
  target: TerminalTarget

  constructor(session: Session, launch: TerminalLaunchTarget, target: TerminalTarget, creator?: Owner) {
    this.session = session
    this.kind = launch.kind
    this.cwd = launch.cwd
    this.#workspaceKey = terminalWorkspaceKey(launch)
    this.target = target
    this.sshAlias = launch.kind === 'ssh' ? launch.workspace.alias : undefined
    this.#creator = creator
  }

  visible(owner: Owner) {
    return this.target.kind === 'conversation' && this.target.id === owner.conversationId && this.#workspaceKey === owner.workspaceKey
      && (this.#creator ? this.#creator.buddyId === owner.buddyId && this.#creator.branchId === owner.branchId : owner.userSessions)
  }

  #claimedBy(owner: Owner) {
    return this.#claim?.runId === owner.runId && this.#claim.generation === owner.generation
      && this.#claim.buddyId === owner.buddyId && this.#claim.branchId === owner.branchId
  }

  summary(owner: Owner) {
    const visible = this.visible(owner)
    const canControl = visible && (!!this.#creator || this.#claimedBy(owner))
    return {
      sessionId: this.session.id,
      kind: this.kind,
      cwd: this.cwd,
      userOwned: !this.#creator,
      canControl,
      canClaim: visible && !this.#creator && !this.#claim,
      exitCode: this.session.exitCode,
    }
  }

  changed() {
    this.#events.emit('changed')
  }

  detach() {
    this.target = { kind: 'directory' }
    this.takeOver()
  }

  takeOver() {
    this.#creator = undefined
    this.#claim = undefined
    this.changed()
  }

  finish(owner: Owner) {
    if (this.#claimedBy(owner))
      this.takeOver()
  }

  async interact(owner: Owner, command: Command, signal: AbortSignal, present: (action: 'show' | 'close') => void): Promise<TerminalAgentResult> {
    signal.throwIfAborted()
    const state = this.summary(owner)
    if (command.action === 'claim' && state.canClaim)
      this.#claim = owner
    else if (!state.canControl)
      return { error: 'TERMINAL_CLAIM_REQUIRED' }
    const sessionId = this.session.id
    switch (command.action) {
      case 'show':
        present('show')
        return { sessionId, status: 'shown' }
      case 'release':
        this.takeOver()
        return { sessionId, status: 'released' }
      case 'close':
        if (!this.#creator)
          return { error: 'TERMINAL_USER_OWNED' }
        present('close')
        await this.session.close()
        return { sessionId, status: 'closed' }
    }

    const data = inputData(command)
    const sent = !!data
    const afterSeq = command.action === 'read' ? command.afterSeq : sent ? this.session.readScreen({}).seq : undefined
    const baseline = afterSeq ?? this.session.seq
    if (sent) {
      if (this.session.exitCode !== null)
        return { error: 'TERMINAL_ENDED' }
      await this.session.write(data)
    }
    const waitMs = 'waitMs' in command && command.waitMs !== undefined ? command.waitMs : sent || command.action === 'open' ? 250 : 0
    if (waitMs && this.session.exitCode === null && this.summary(owner).canControl) {
      const deadline = Date.now() + waitMs
      if (this.session.seq === baseline) {
        const timeout = AbortSignal.timeout(waitMs)
        await once(this.#events, 'changed', { signal: AbortSignal.any([timeout, signal]) }).catch(() => signal.throwIfAborted())
      }
      const settle = Math.min(75, deadline - Date.now())
      if (settle > 0 && this.session.seq !== baseline && this.session.exitCode === null && (sent || command.action === 'open'))
        await delay(settle, undefined, { signal })
    }
    signal.throwIfAborted()
    const current = this.summary(owner)
    if (!current.canControl)
      return { error: 'TERMINAL_USER_CONTROLLED', sent }
    const screen = this.session.readScreen({ afterSeq, lines: command.action === 'read' ? command.lines : undefined })
    return { ...current, ...screen, ...(sent && { sent }) }
  }
}

function inputData(command: Command) {
  switch (command.action) {
    case 'write': return command.data + (command.submit ? '\r' : '')
    case 'enter': return '\r'
    case 'interrupt': return '\x03'
    case 'send_keys': return terminalKeys[command.key]
    default: return ''
  }
}
