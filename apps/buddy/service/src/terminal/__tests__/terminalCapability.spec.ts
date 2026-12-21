import { randomUUID } from 'node:crypto'
import { cwd } from 'node:process'
import { describe, expect, it } from 'vitest'
import { SessionToolScope } from '../../agent/extensions/discovery/SessionToolScope'
import { PermissionEngine } from '../../permissions/PermissionEngine'
import { createTerminalCapability } from '../terminalCapability'

const signal = new AbortController().signal
const sessionId = randomUUID()
const capability = createTerminalCapability({
  conversationId: 'task',
  cwd: cwd(),
  getRunId: () => 'run',
  executionProfile: 'workspace_write',
  grants: [],
  sessionMode: 'interactive',
  signal,
}, async () => ({ error: 'TERMINAL_UNAVAILABLE' }))

function classify(toolName: string, input: Record<string, unknown>) {
  return capability.classify({ type: 'tool_call', toolName, toolCallId: 'call', input }, signal)
}

describe('terminal execution permissions', () => {
  it('treats partial input and special keys as host execution, not sandboxed or read-only commands', async () => {
    const scope = new SessionToolScope(capability.disclosure!, { mode: 'all' }, 'read_only')
    const engine = new PermissionEngine()
    const cases = [
      ['lexora_terminal_open', {}],
      ['lexora_terminal_write', { sessionId, data: 'echo hello' }],
      ['lexora_terminal_act', { sessionId, action: 'send_keys', key: 'ctrl+d' }],
      ['lexora_terminal_act', { sessionId, action: 'enter' }],
      ['lexora_terminal_act', { sessionId, action: 'close' }],
    ] as const
    for (const [toolName, input] of cases) {
      expect(scope.denial(toolName)).toBe('ROLE_FILE_ACCESS_READ_ONLY')
      const classification = await classify(toolName, input)
      if (!classification || 'blocked' in classification)
        throw new Error('Expected a classified terminal command')
      const request = { ...classification, owner: { kind: 'conversation' as const, id: 'task' }, approvalPolicy: 'policy' as const, approvalAvailable: true, cwd: cwd(), arguments: input, toolName, grants: [] }
      await expect(engine.decide({ ...request, profile: 'read_only' })).resolves.toMatchObject({ type: 'deny', code: 'READ_ONLY_PROFILE' })
      await expect(engine.decide({ ...request, profile: 'workspace_write' })).resolves.toMatchObject({ type: 'ask' })
      await expect(engine.decide({ ...request, profile: 'full_access' })).resolves.toEqual({ type: 'allow' })
    }
    expect(scope.denial('lexora_terminal_read')).toBeNull()
    expect(await classify('lexora_terminal_read', { sessionId })).toEqual({ access: 'read' })
  })

  it('does not accept a hidden action, owner or write through a read tool', async () => {
    for (const action of ['finish', 'enter', 'close'])
      expect(await classify('lexora_terminal_sessions', { sessionId, action })).toMatchObject({ blocked: true })
    expect(await classify('lexora_terminal_sessions', { action: 'finish' })).toMatchObject({ blocked: true })
    expect(await classify('lexora_terminal_read', { sessionId, action: 'write', data: 'echo' })).toMatchObject({ blocked: true })
    expect(await classify('lexora_terminal_open', { conversationId: 'other' })).toMatchObject({ blocked: true })
  })
})
