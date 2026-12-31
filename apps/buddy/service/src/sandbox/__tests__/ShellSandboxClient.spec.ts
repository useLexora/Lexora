import type { SandboxCommand } from '../../../../shared/permissions/shellSandbox'
import type { RuntimeRpcPeerContract } from '../../../../shared/runtime/rpcPeer'
import type { SandboxClientEvent, SandboxClientSettlement } from '../ShellSandboxClient'
import { deferred } from '@buddy-tests/deferred'
import { describe, expect, it } from 'vitest'
import { diagnosticContext } from '../../diagnostics/diagnosticContext'
import { observeSandboxClient } from '../observeSandboxClient'
import { ShellSandboxClient } from '../ShellSandboxClient'

function fixture() {
  const response = deferred<unknown>()
  const notifications: Array<{ method: string, params: unknown }> = []
  const listeners = new Set<(method: string, params: unknown) => void>()
  let requestId = ''
  let executionId = ''
  let dispatchId = ''
  const requested = deferred<void>()
  const handlers = new Map<string, (params: unknown) => unknown>()
  const peer: RuntimeRpcPeerContract = {
    notify: (method, params) => { notifications.push({ method, params }) },
    onNotification: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    onRequest: (method, handler) => {
      handlers.set(method, handler)
      return () => {
        handlers.delete(method)
      }
    },
    request: async (_method, params) => {
      requestId = (params as SandboxCommand).requestId
      executionId = (params as SandboxCommand).executionId!
      dispatchId = (params as SandboxCommand).dispatchId!
      requested.resolve()
      return response.promise
    },
    close: () => {},
  }
  const client = new ShellSandboxClient(peer)
  const controller = new AbortController()
  const events: SandboxClientEvent[] = []
  client.onDidChange(event => events.push(event))
  const execute = (supervision?: Parameters<ShellSandboxClient['exec']>[3]) => client.exec({ command: 'private command text', cwd: '/workspace', roots: ['/workspace'], workspaceRoots: [], resourceReadRoots: [], additionalDirectories: [], readOnly: true }, { onData: () => {}, signal: controller.signal }, async () => false, supervision)
  return { client, controller, events, execute, notifications, response, requested: requested.promise, record(processId: string, settlement: 'pending' | 'released' | 'unknown', overrides: Record<string, unknown> = {}) {
    return handlers.get('sandbox.settlement')!({ requestId, executionId, dispatchId, processId, settlement, launchState: settlement === 'pending' ? 'authorized' : 'settled', ...overrides })
  }, backend(revision: number, kind: string, result?: unknown, process?: unknown) {
    for (const listener of listeners) listener('host.sandbox.lifecycle', { requestId, revision, kind, snapshot: { phase: kind === 'settled' ? 'finished' : 'running', started: true, waiting: 0, cancellation: 'none', ...result ? { result } : {}, ...process ? { process } : {} } })
  } }
}

describe('sandbox client facts', () => {
  it('acknowledges startup only after the service persistence callback resolves', async () => {
    const f = fixture()
    const persisted = deferred<void>()
    const entered = deferred<void>()
    const pending = f.execute({ async onSettlement(record) {
      if (record.launchState === 'authorized') {
        entered.resolve()
        await persisted.promise
      }
    } })
    await f.requested
    let acknowledged = false
    const acknowledgement = Promise.resolve(f.record('native-identity', 'pending')).then((value) => {
      acknowledged = true
      return value
    })
    await entered.promise
    expect(acknowledged).toBe(false)
    persisted.resolve()
    await expect(acknowledgement).resolves.toEqual({ accepted: true })
    await f.record('native-identity', 'released')
    f.response.resolve({ ok: true, exitCode: 0 })
    await pending
    await f.client.dispose()
  })

  it('rejects a late startup acknowledgement after cancellation', async () => {
    const f = fixture()
    const persisted = deferred<void>()
    const entered = deferred<void>()
    const pending = f.execute({ async onSettlement(record) {
      if (record.launchState === 'authorized') {
        entered.resolve()
        await persisted.promise
      }
    } })
    const rejected = expect(pending).rejects.toThrow()
    await f.requested
    const acknowledgement = Promise.resolve(f.record('native-identity', 'pending'))
    const denied = expect(acknowledgement).rejects.toThrow('SANDBOX_CANCELLED')
    await entered.promise
    f.controller.abort()
    persisted.resolve()
    await denied
    f.response.resolve({ ok: false, code: 'SANDBOX_CANCELLED' })
    await rejected
    await f.client.dispose()
  })

  it('releases only a trusted pre-dispatch rejection and retains unproven failures', async () => {
    for (const notStarted of [true, false]) {
      const f = fixture()
      const states = new Map<string, string>()
      const pending = f.execute({ onSettlement: ({ processId, settlement }) => {
        states.set(processId, settlement)
      } })
      f.response.resolve({ ok: false, code: 'SANDBOX_UNAVAILABLE', ...(notStarted ? { notStarted: true } : {}) })
      await expect(pending).rejects.toThrow('SANDBOX_UNAVAILABLE')
      expect([...states.values()]).toEqual([notStarted ? 'released' : 'unknown'])
      await f.client.dispose()
    }
  })

  it.each(['SANDBOX_TIMEOUT', 'SANDBOX_CANCELLED', 'SANDBOX_FAILED'])('never accepts a contradictory not-started flag for %s', async (code) => {
    const f = fixture()
    const records: SandboxClientSettlement[] = []
    const pending = f.execute({ onSettlement(record) {
      records.push(record)
    } })
    await f.requested
    f.response.resolve({ ok: false, code, notStarted: true })
    await expect(pending).rejects.toThrow('The command outcome is unknown')
    expect(records.at(-1)).toMatchObject({ settlement: 'unknown', launchState: 'settled' })
    expect(records.some(record => record.notStarted)).toBe(false)
    await f.client.dispose()
  })

  it.each(['started', 'pending', 'released', 'cancelled', 'transport'] as const)('does not seal a rejection over %s evidence', async (kind) => {
    const f = fixture()
    const records: SandboxClientSettlement[] = []
    const pending = f.execute({ onSettlement(record) {
      records.push(record)
    } })
    await f.requested
    const rejection = { ok: false, code: 'SANDBOX_DIRECTORY_CHANGED', notStarted: true }
    if (kind === 'started')
      f.backend(1, 'started')
    if (kind === 'pending' || kind === 'released')
      await f.record('native-identity', 'pending')
    if (kind === 'released')
      await f.record('native-identity', 'released')
    if (kind === 'cancelled')
      f.controller.abort()
    if (kind === 'transport') {
      f.backend(1, 'settled', rejection)
      f.response.reject(new Error('private transport detail'))
    }
    else {
      f.response.resolve(rejection)
    }
    await expect(pending).rejects.toThrow(kind === 'cancelled' ? /abort/i : /The command outcome is unknown/)
    expect(records.at(-1)).toMatchObject({ settlement: kind === 'released' ? 'released' : 'unknown', launchState: 'settled' })
    expect(records.some(record => record.notStarted)).toBe(false)
    await f.client.dispose()
  })

  it('rejects stale bindings and prevents in-flight or late startup acknowledgements from crossing the response', async () => {
    const f = fixture()
    const persisted = deferred<void>()
    const records: SandboxClientSettlement[] = []
    const pending = f.execute({ async onSettlement(record) {
      records.push(record)
      if (record.launchState === 'authorized')
        await persisted.promise
    } })
    await f.requested
    for (const key of ['requestId', 'executionId', 'dispatchId'])
      await expect(f.record('wrong', 'pending', { [key]: '00000000-0000-4000-8000-000000000001' })).rejects.toThrow('SANDBOX_CANCELLED')
    await expect(f.record('forged', 'released', { notStarted: true })).rejects.toThrow()
    await expect(f.record(JSON.stringify({ kind: 'sandbox-dispatch' }), 'released')).rejects.toThrow('SANDBOX_FAILED')
    await expect(f.record(JSON.stringify({ kind: 'sandbox-job', executionId: 'other' }), 'pending')).rejects.toThrow('SANDBOX_FAILED')
    const ack = f.record('native-identity', 'pending')
    f.response.resolve({ ok: false, code: 'SANDBOX_UNAVAILABLE', notStarted: true })
    await expect(pending).rejects.toThrow('The command outcome is unknown')
    persisted.resolve()
    await expect(ack).rejects.toThrow('SANDBOX_CANCELLED')
    await expect(f.record('late', 'pending')).rejects.toThrow('SANDBOX_CANCELLED')
    expect(records.at(-1)).toMatchObject({ settlement: 'unknown', launchState: 'settled' })
    expect(records.some(record => record.notStarted || ['late', 'wrong', 'forged'].includes(record.processId))).toBe(false)
    await f.client.dispose()
  })

  it('requires a trusted tree release receipt even when the backend returns success', async () => {
    const f = fixture()
    const states = new Map<string, string>()
    const pending = f.execute({ onSettlement: ({ processId, settlement }) => {
      states.set(processId, settlement)
    } })
    await f.requested
    f.backend(1, 'process', undefined, { phase: 'resources_released', pid: 1234, processId: JSON.stringify({ kind: 'native-shell', pid: 1234 }) })
    f.backend(2, 'settled', { ok: true, exitCode: 0 })
    f.response.resolve({ ok: true, exitCode: 0 })
    await pending
    expect([...states.values()]).toEqual(['unknown'])
    await f.client.dispose()
  })

  it('retains actual tree release facts after cancellation without treating cancellation delivery as proof', async () => {
    const f = fixture()
    const states = new Map<string, string>()
    const identity = JSON.stringify({ kind: 'native-shell', pid: 1234, startTime: '12345', bootId: 'fixture' })
    const pending = f.execute({ onSettlement: ({ processId, settlement }) => {
      states.set(processId, settlement)
    } })
    const rejected = expect(pending).rejects.toThrow()
    await f.requested
    await f.record(identity, 'pending')
    f.backend(1, 'process', undefined, { phase: 'spawned', pid: 1234, processId: identity })
    f.controller.abort()
    expect([...states.values()]).toEqual(['pending', 'pending'])
    await f.record(identity, 'released')
    f.backend(2, 'process', undefined, { phase: 'resources_released', pid: 1234, processId: identity })
    f.response.resolve({ ok: false, code: 'SANDBOX_CANCELLED' })
    await rejected
    expect([...states.values()]).toEqual(['released', 'released'])
    await f.client.dispose()
  })
  it('retains tool correlation across incoming backend notifications outside the original async scope', async () => {
    const f = fixture()
    const records: import('../../../../shared/diagnostics/applicationDiagnostic').ApplicationDiagnostic[] = []
    const subscription = observeSandboxClient(f.client, event => records.push(event))
    const pending = diagnosticContext.run({ runId: 'run-fixture', toolCallId: 'tool-fixture' }, f.execute)
    await f.requested
    f.backend(1, 'started')
    f.response.resolve({ ok: true, exitCode: 0 })
    await pending
    expect(records).toHaveLength(3)
    expect(records.every(event => event.runId === 'run-fixture' && event.toolCallId === 'tool-fixture')).toBe(true)
    subscription.dispose()
    await f.client.dispose()
  })

  it('keeps successful settlement distinct from cleanup and ignores stale backend messages', async () => {
    const f = fixture()
    const pending = f.execute()
    await f.requested
    f.backend(2, 'started')
    f.backend(1, 'started')
    f.backend(3, 'settled', { ok: true, exitCode: 0 })
    f.response.resolve({ ok: true, exitCode: 0 })
    await expect(pending).resolves.toEqual({ exitCode: 0 })
    f.controller.abort()
    await f.client.dispose()
    expect(f.notifications).toEqual([])
    expect(f.events.map(event => event.kind)).toEqual(['requested', 'backend', 'backend', 'returned'])
    expect(JSON.stringify(f.events)).not.toContain('private command')
    const backend = f.events.find(event => event.kind === 'backend')
    expect(backend?.kind === 'backend' && Object.isFrozen(backend.event.snapshot)).toBe(true)
  })

  it('reports cancellation immediately and preserves a later successful backend result', async () => {
    const f = fixture()
    const pending = f.execute()
    const rejected = expect(pending).rejects.toThrow()
    await f.requested
    f.controller.abort()
    expect(f.events.map(event => event.kind)).toEqual(['requested', 'cancel-requested'])
    f.backend(1, 'settled', { ok: true, exitCode: 0 })
    f.response.resolve({ ok: true, exitCode: 0 })
    await rejected
    await f.client.dispose()
    expect(f.notifications.map(event => event.method)).toEqual(['host.sandbox.cancel'])
    expect(f.events.at(-1)).toMatchObject({ kind: 'returned', result: { ok: true, exitCode: 0 } })
    expect(f.events.some(event => event.kind === 'transport-failed')).toBe(false)
  })

  it('reports transport uncertainty without fabricating backend settlement', async () => {
    const f = fixture()
    const pending = f.execute()
    f.response.reject(new Error('private transport detail'))
    await expect(pending).rejects.toThrow()
    await f.client.dispose()
    expect(f.events.map(event => event.kind)).toEqual(['requested', 'transport-failed', 'cancel-requested'])
    expect(JSON.stringify(f.events)).not.toContain('private transport detail')
  })
})
