import type { RuntimeRequestHandler, RuntimeRpcPeerContract } from '../../../../shared/runtime/rpcPeer'
import { randomUUID } from 'node:crypto'
import { deferred } from '@buddy-tests/deferred'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resolveWindowsSandbox } from '../../../../platform/process/windowsSandbox'
import { prepareWindowsSandboxFilesystem } from '../../../../platform/process/windowsSandboxProcess'
import { runSandboxCommand } from '../../../../service/src/sandbox/runSandboxCommand'
import { registerSandboxHostRpc } from '../registerSandboxHostRpc'

vi.mock('electron', () => ({}))
vi.mock('../sandboxProcess?modulePath', () => ({ default: 'sandbox-process' }))
vi.mock('../../../../shared/platform/identifiers', async original => ({
  ...await original<typeof import('../../../../shared/platform/identifiers')>(),
  isWindows: () => true,
  isLinux: () => false,
}))
vi.mock('../../../../platform/process/windowsSandbox', () => ({ resolveWindowsSandbox: vi.fn() }))
vi.mock('../../../../platform/process/windowsSandboxProcess', () => ({ prepareWindowsSandboxFilesystem: vi.fn() }))
vi.mock('../../../../service/src/permissions/sensitivePaths', () => ({ resolveSensitivePathRoots: () => [] }))
vi.mock('../../../../service/src/sandbox/sandboxFilesystemPolicy', () => ({ existingSandboxPaths: async () => [], existingSandboxSensitivePaths: async () => [] }))
vi.mock('../../../../service/src/sandbox/backends/windows/createPolicy', () => ({ createWindowsSandboxPolicy: async () => ({ grants: [] }) }))
vi.mock('../../../../service/src/sandbox/runSandboxCommand', () => ({ runSandboxCommand: vi.fn() }))

function fixture(paused = false) {
  const requests = new Map<string, RuntimeRequestHandler>()
  const peer: RuntimeRpcPeerContract = {
    onRequest(method, handler) {
      requests.set(method, handler)
      return () => requests.delete(method)
    },
    onNotification: () => () => {},
    notify: () => {},
    close: () => {},
    request: async () => { throw new Error('Unexpected host request') },
  }
  const host = registerSandboxHostRpc(peer, { buddyHome: 'C:\\profile', protectedRoots: ['C:\\profile'], searchDirectory: 'C:\\tools', windowsShell: 'C:\\shell.exe', windowsSandbox: 'C:\\sandbox.exe' }, paused)
  const execute = (requestId = randomUUID()) => requests.get('host.sandbox.exec')!({ requestId, command: 'fixture', roots: ['C:\\workspace'], cwd: 'C:\\workspace', readOnly: true })
  const prepare = () => requests.get('host.sandbox.prepare')!({ roots: ['C:\\workspace'] })
  return { host, execute, prepare, requests }
}

beforeEach(() => {
  vi.stubEnv('SystemRoot', 'C:\\Windows')
  vi.mocked(resolveWindowsSandbox).mockResolvedValue('C:\\sandbox.exe')
  vi.mocked(prepareWindowsSandboxFilesystem).mockResolvedValue(undefined)
  vi.mocked(runSandboxCommand).mockResolvedValue({ ok: true, exitCode: 0 })
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.resetAllMocks()
})

describe('sandbox host shutdown on Windows', () => {
  it('removes the RPC binding and cancels the command and preparation together, awaiting both', async () => {
    const commandStarted = deferred<AbortSignal>()
    const preparationStarted = deferred<AbortSignal>()
    const commandReleased = deferred<void>()
    const preparationReleased = deferred<void>()
    vi.mocked(runSandboxCommand).mockImplementationOnce(async (_input, { signal }) => {
      commandStarted.resolve(signal)
      await commandReleased.promise
      return { ok: false, code: 'SANDBOX_CANCELLED' }
    })
    vi.mocked(prepareWindowsSandboxFilesystem).mockImplementationOnce(async (_exe, _grants, signal) => {
      preparationStarted.resolve(signal)
      await preparationReleased.promise
      signal.throwIfAborted()
    })
    const { host, execute, requests } = fixture()
    const execution = execute()
    const [command, preparation] = await Promise.all([commandStarted.promise, preparationStarted.promise])
    let closed = false
    const disposal = host.dispose().then(() => {
      closed = true
    })
    expect(command.aborted && preparation.aborted).toBe(true)
    expect(requests.size).toBe(0)
    commandReleased.resolve()
    await expect(execution).resolves.toMatchObject({ ok: false, code: 'SANDBOX_CANCELLED' })
    expect(closed).toBe(false)
    preparationReleased.resolve()
    await disposal
    expect(host.active).toBe(false)
  })

  it('does not turn cancellation during host setup into a not-started response', async () => {
    const { host, execute } = fixture()
    const resolving = deferred<void>()
    const resolved = deferred<string>()
    vi.mocked(resolveWindowsSandbox).mockImplementationOnce(() => {
      resolving.resolve()
      return resolved.promise
    })
    const command = execute()
    await resolving.promise
    const pausing = host.pause()
    resolved.resolve('C:\\sandbox.exe')
    await expect(command).resolves.toEqual({ ok: false, code: 'SANDBOX_CANCELLED' })
    await pausing
    await host.dispose()
  })

  it('does not accept an aborted command as proof that native sandbox cleanup succeeded', async () => {
    const started = deferred<void>()
    vi.mocked(runSandboxCommand).mockImplementationOnce(async (_input, { signal, onLifecycle }) => {
      started.resolve()
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
      onLifecycle?.({ revision: 1, kind: 'process', snapshot: { phase: 'running', waiting: 0, started: true, cancellation: 'requested', process: { phase: 'cleanup_failed' } } })
      return { ok: false, code: 'SANDBOX_CANCELLED' }
    })
    const { host, execute } = fixture()
    const command = execute()
    await started.promise
    await expect(host.pause()).rejects.toThrow('SANDBOX_CLEANUP_FAILED')
    await expect(command).resolves.toMatchObject({ code: 'SANDBOX_CANCELLED' })
    host.resume()
    await expect(execute()).resolves.toMatchObject({ ok: true })
    await host.dispose()
  })

  it('does not launch work on a peer bound during a restart and can resume without forgetting accepted command IDs', async () => {
    const { host, execute, prepare } = fixture(true)
    const requestId = randomUUID()
    await expect(execute(requestId)).resolves.toEqual({ ok: false, code: 'SANDBOX_BUSY', notStarted: true })
    await expect(prepare()).rejects.toThrow('SANDBOX_UNAVAILABLE')
    expect(resolveWindowsSandbox).not.toHaveBeenCalled()
    host.resume()
    await expect(prepare()).resolves.toEqual({ ok: true })
    await expect(execute(requestId)).resolves.toEqual({ ok: true, exitCode: 0 })
    await host.pause()
    await expect(execute()).resolves.toMatchObject({ code: 'SANDBOX_BUSY', notStarted: true })
    host.resume()
    await expect(execute(requestId)).resolves.toEqual({ ok: false, code: 'SANDBOX_BUSY' })
    await expect(execute()).resolves.toEqual({ ok: true, exitCode: 0 })
    await host.dispose()
  })

  it('resumes interrupted background work even when cancellation settles after the restart was abandoned', async () => {
    const started = deferred<AbortSignal>()
    const resumed = deferred<AbortSignal>()
    const released = deferred<void>()
    vi.mocked(prepareWindowsSandboxFilesystem).mockImplementationOnce(async (_exe, _grants, signal) => {
      started.resolve(signal)
      await released.promise
      signal.throwIfAborted()
    }).mockImplementationOnce(async (_exe, _grants, signal) => resumed.resolve(signal))
    const { host } = fixture()
    const first = await started.promise
    const pausing = host.pause()
    expect(first.aborted).toBe(true)
    host.resume()
    released.resolve()
    await pausing
    const second = await resumed.promise
    expect(second.aborted).toBe(false)
    await host.dispose()
    expect(second.aborted).toBe(true)
  })

  it('keeps a late preparation cancelled even if the same workspace is requested again after rollback', async () => {
    const stalled = deferred<string>()
    const checking = deferred<void>()
    vi.mocked(resolveWindowsSandbox).mockResolvedValueOnce('C:\\sandbox.exe').mockImplementationOnce(() => {
      checking.resolve()
      return stalled.promise
    })
    const { host, prepare } = fixture()
    const first = prepare()
    await checking.promise
    const pausing = host.pause()
    host.resume()
    const second = prepare()
    stalled.resolve('C:\\sandbox.exe')
    await expect(first).rejects.toMatchObject({ name: 'AbortError' })
    await expect(second).resolves.toEqual({ ok: true })
    await pausing
    expect(vi.mocked(prepareWindowsSandboxFilesystem).mock.calls.filter(call => !call[3]?.background)).toHaveLength(1)
    await host.dispose()
  })
})
