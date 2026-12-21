import type { TerminalAgentRequest } from '../../../../shared/terminal/terminalAgent'
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { AgentTerminal } from '../agentTerminal'

const owner: TerminalAgentRequest['owner'] = { conversationId: 'task', buddyId: 'actor', branchId: 'main', runId: 'first', generation: 1, workspaceKey: null, userSessions: true }
const next = { ...owner, runId: 'next', generation: 2 }

function terminal(creator?: TerminalAgentRequest['owner']) {
  const id = randomUUID()
  const input: string[] = []
  const session = {
    id,
    seq: 1,
    exitCode: null as number | null,
    readScreen: () => ({ seq: 1, screen: 'normal' as const, text: 'output', input: null, lastCommand: null, reset: false, truncated: false, exitCode: session.exitCode }),
    snapshot: () => ({ seq: 1, cols: 80, rows: 24, data: '', exitCode: session.exitCode }),
    async resize() {},
    async write(data: string) { input.push(data) },
    async close() { session.exitCode = 0 },
  }
  const entry = new AgentTerminal(session, { kind: 'local', cwd: '/work' }, { kind: 'conversation', id: 'task' }, creator)
  const run = (command: TerminalAgentRequest['command'], turn = owner, signal = new AbortController().signal) => entry.interact(turn, command, signal, () => {})
  return { entry, run, sessionId: id, input, session }
}

describe('interactive terminal ownership', () => {
  it('reuses the same agent PTY across turns but not tasks, branches, actors or workspace changes', async () => {
    const { entry, run, sessionId, input } = terminal(owner)
    entry.finish(owner)
    for (const change of [{ conversationId: 'other' }, { branchId: 'other' }, { buddyId: 'other' }, { workspaceKey: 'other' }]) {
      const foreign = { ...next, ...change }
      expect(entry.visible(foreign)).toBe(false)
      await expect(run({ action: 'enter', sessionId, waitMs: 0 }, foreign)).resolves.toHaveProperty('error')
    }
    await run({ action: 'write', sessionId, data: 'cmd', waitMs: 0 }, next)
    await run({ action: 'send_keys', key: 'left', sessionId, waitMs: 0 }, next)
    await run({ action: 'interrupt', sessionId, waitMs: 0 }, next)
    await run({ action: 'write', sessionId, data: 'again', submit: true, waitMs: 0 }, next)
    expect(input).toEqual(['cmd', '\x1B[D', '\x03', 'again\r'])
  })

  it('limits claims to one interactive turn and does not close user terminals', async () => {
    const { entry, run, sessionId, session } = terminal()
    expect(entry.visible({ ...owner, userSessions: false })).toBe(false)
    await expect(run({ action: 'read', sessionId })).resolves.toEqual({ error: 'TERMINAL_CLAIM_REQUIRED' })
    await expect(run({ action: 'claim', sessionId })).resolves.toMatchObject({ text: 'output', canControl: true })
    await expect(run({ action: 'close', sessionId })).resolves.toEqual({ error: 'TERMINAL_USER_OWNED' })
    expect(session.exitCode).toBeNull()
    expect(entry.summary(next)).toMatchObject({ canClaim: false, canControl: false })
    entry.finish(owner)
    expect(entry.summary(next)).toMatchObject({ canClaim: true, canControl: false })
    await run({ action: 'claim', sessionId }, next)
    entry.finish(owner)
    expect(entry.summary(next).canControl).toBe(true)
    entry.detach()
    expect(entry.visible(next)).toBe(false)
  })

  it('yields mid-wait without exposing subsequent output or replaying delivered input', async () => {
    const { entry, run, sessionId, input } = terminal(owner)
    const pending = run({ action: 'write', sessionId, data: 'first', waitMs: 30000 })
    await Promise.resolve()
    entry.takeOver()
    await expect(pending).resolves.toEqual({ error: 'TERMINAL_USER_CONTROLLED', sent: true })
    await expect(run({ action: 'enter', sessionId })).resolves.toEqual({ error: 'TERMINAL_CLAIM_REQUIRED' })
    expect(input).toEqual(['first'])
  })

  it('cancels waits and cannot send to an exited process', async () => {
    const { run, sessionId, session, input } = terminal(owner)
    const controller = new AbortController()
    const pending = run({ action: 'read', sessionId, afterSeq: 1, waitMs: 30000 }, owner, controller.signal)
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    session.exitCode = 23
    await expect(run({ action: 'read', sessionId })).resolves.toMatchObject({ exitCode: 23, text: 'output' })
    await expect(run({ action: 'write', sessionId, data: 'late' })).resolves.toEqual({ error: 'TERMINAL_ENDED' })
    expect(input).toEqual([])
  })
})
