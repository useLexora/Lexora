import type { MessagePort } from 'node:worker_threads'
import type { SandboxClientEvent } from '../../../../service/src/sandbox/ShellSandboxClient'
import type { SandboxCommand } from '../../../../shared/permissions/shellSandbox'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rename, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MessageChannel } from 'node:worker_threads'
import { afterEach, expect, it, vi } from 'vitest'
import { RuntimeRpcPeer } from '../../../../platform/ipc/runtimeRpcPeer'
import { runWindowsSandboxProcess } from '../../../../platform/process/windowsSandboxProcess'
import { createInterruptedToolEvidenceReader } from '../../../../service/src/changes/interruptedToolEvidence'
import { MutationCoordinator } from '../../../../service/src/changes/MutationCoordinator'
import { createMutationRepository, SANDBOX_REJECTION_REASON } from '../../../../service/src/changes/mutationRepository'
import { ShellSandboxClient } from '../../../../service/src/sandbox/ShellSandboxClient'
import { openBuddyDatabase } from '../../../../service/src/storage/database'
import { ShellSandboxError } from '../../../../shared/permissions/shellSandbox'
import { registerSandboxHostRpc } from '../registerSandboxHostRpc'

// Exercise the Windows host and TS policy with real temporary directories, not the native LPAC broker.
vi.mock('electron', () => ({}))
vi.mock('../sandboxProcess?modulePath', () => ({ default: 'sandbox-process' }))
vi.mock('node:process', async (original) => {
  const actual = await original<{ default: NodeJS.Process }>()
  return { ...actual, default: { ...actual.default, platform: 'win32' } }
})
vi.mock('../../../../platform/currentPlatform', async () => ({
  currentPlatform: (await import('../../../../shared/platform')).resolveBuddyPlatform(globalThis.process.platform),
}))
vi.mock('../WindowsSandboxPreparation', () => ({
  WindowsSandboxPreparation: class {
    start() {}
    pause() {}
  },
}))
vi.mock('../../../../platform/process/windowsSandbox', () => ({ resolveWindowsSandbox: async (path: string) => path }))
vi.mock('../../../../platform/process/windowsSandboxProcess', () => ({ runWindowsSandboxProcess: vi.fn() }))
vi.mock('../../../../service/src/permissions/sensitivePaths', () => ({ resolveSensitivePathRoots: () => [] }))

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function peer(port: MessagePort) {
  return new RuntimeRpcPeer({ transport: {
    postMessage: message => port.postMessage(message),
    subscribe(listener) {
      port.on('message', listener)
      return () => port.off('message', listener)
    },
  } })
}

async function grant(path: string) {
  const metadata = await stat(path, { bigint: true })
  return { path, access: 'write' as const, device: String(metadata.dev), inode: String(metadata.ino), birthtimeNs: String(metadata.birthtimeNs) }
}

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sandbox-policy-dispatch-')))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const cwd = join(root, 'workspace')
  await mkdir(cwd)
  const path = join(root, 'additional')
  await mkdir(path)
  const stale = await grant(path)
  await rename(path, join(root, 'original'))
  await mkdir(path)
  vi.stubEnv('SystemRoot', root)
  vi.stubEnv('USERPROFILE', root)
  vi.stubEnv('PATH', '')
  const { port1, port2 } = new MessageChannel()
  const main = peer(port1)
  const runtime = peer(port2)
  const host = registerSandboxHostRpc(main, { buddyHome: root, protectedRoots: [], searchDirectory: root, windowsSandbox: join(root, 'broker.exe'), windowsShell: join(root, 'pwsh.exe') })
  const client = new ShellSandboxClient(runtime)
  const database = openBuddyDatabase({ databasePath: ':memory:' })
  const mutations = new MutationCoordinator({ repository: createMutationRepository(database) })
  cleanups.push(async () => {
    await client.dispose()
    await host.dispose()
    main.close(new Error('closed'))
    runtime.close(new Error('closed'))
    port1.close()
    port2.close()
    await mutations.dispose()
    database.close()
  })
  const events: SandboxClientEvent[] = []
  client.onDidChange(event => events.push(event))
  const signal = new AbortController().signal
  const lease = await mutations.acquire({ runId: 'run', invocationId: randomUUID(), toolCall: { toolCallId: 'call', toolName: 'powershell' }, lifetime: 'external', coordination: 'observe', claims: [], signal })
  const execute = (overrides: Partial<SandboxCommand>) => mutations.withInvocation(lease, () => client.exec({
    command: 'Write-Output private-command',
    cwd,
    roots: [cwd],
    workspaceRoots: [cwd],
    resourceReadRoots: [],
    additionalDirectories: [],
    readOnly: false,
    ...overrides,
  }, { signal, onData() {} }, async () => false, {
    onSettlement(record) {
      if (!mutations.recordOwnedProcessSettlement({ ...record, invocationId: lease.invocationId }))
        throw new Error('SHELL_INVOCATION_EXPIRED')
    },
  }))
  return { execute, events, database, lease, mutations, cwd, stale, read: () => createInterruptedToolEvidenceReader(database)('run') }
}

it.each([
  ['replaced temporary grant', 'SANDBOX_DIRECTORY_CHANGED'],
  ['missing persistent root', 'SANDBOX_DIRECTORY_CHANGED'],
  ['replaced persistent root', 'SANDBOX_DIRECTORY_CHANGED'],
  ['working directory outside the grants', 'SANDBOX_UNAVAILABLE'],
] as const)('seals a %s failure from Windows policy through the real RPC response before lease cleanup', async (kind, code) => {
  const f = await fixture()
  if (kind === 'missing persistent root')
    await rm(f.stale.path, { recursive: true })
  const overrides = kind === 'replaced temporary grant'
    ? { additionalDirectories: [f.stale] }
    : kind === 'working directory outside the grants'
      ? { cwd: f.stale.path }
      : { roots: [f.cwd, f.stale.path], rootIdentities: [await grant(f.cwd), f.stale] }
  await expect(f.execute(overrides)).rejects.toThrow(`${code}: The sandboxed command did not start.`)
  expect(runWindowsSandboxProcess).not.toHaveBeenCalled()
  expect(f.events.filter(event => event.kind === 'backend').map(event => event.event.kind)).toEqual(['preparing', 'settled'])
  expect(f.events.at(-1)).toMatchObject({ kind: 'returned', result: { ok: false, code, notStarted: true } })
  expect(f.mutations.getInvocationSettlement(f.lease.invocationId)).toBe('released')
  expect(f.database.prepare(`SELECT e.reason, p.settlement, json_extract(p.process_id, '$.platform') AS platform, x.launch_state
    FROM run_mutation_evidence e JOIN run_mutation_processes p USING (invocation_id, process_id)
    JOIN run_mutation_executions x USING (invocation_id) WHERE e.kind = 'constructive' AND e.actor = 'system'`).all())
    .toEqual([{ reason: SANDBOX_REJECTION_REASON[code], settlement: 'released', platform: 'win32', launch_state: 'settled' }])
  await f.lease.release()
  expect(f.read().calls).toEqual([{ toolCallId: 'call', toolName: 'powershell', execution: 'not-started', sandboxCode: code, process: 'release-confirmed', paths: [] }])
})

it('preserves a first rejection but does not attribute it to a later executed dispatch on the same lease', async () => {
  const f = await fixture()
  await expect(f.execute({ additionalDirectories: [f.stale] })).rejects.toThrow('The sandboxed command did not start')
  vi.mocked(runWindowsSandboxProcess).mockImplementationOnce(async (_exe, _request, options) => {
    const { executionId, dispatchId } = options
    const processId = JSON.stringify({ kind: 'sandbox-job', executionId, dispatchId })
    await options.onSettlement?.({ processId, executionId, dispatchId, launchState: 'authorized', settlement: 'pending' })
    options.onStarted()
    await options.onSettlement?.({ processId, executionId, dispatchId, launchState: 'settled', settlement: 'released' })
    return 7
  })
  await expect(f.execute({})).resolves.toEqual({ exitCode: 7 })
  expect(runWindowsSandboxProcess).toHaveBeenCalledTimes(1)
  await f.lease.release()
  expect(f.database.prepare('SELECT reason FROM run_mutation_evidence').all()).toEqual([{ reason: SANDBOX_REJECTION_REASON.SANDBOX_DIRECTORY_CHANGED }])
  expect(f.read().calls).toEqual([{ toolCallId: 'call', toolName: 'powershell', execution: 'unknown', process: 'release-confirmed', paths: [] }])
})

it('rolls back the evidence and keeps the dispatch unknown if committing a rejection fails', async () => {
  const f = await fixture()
  f.database.exec(`CREATE TEMP TRIGGER reject_seal BEFORE UPDATE ON run_mutation_executions
    WHEN EXISTS (SELECT 1 FROM run_mutation_evidence WHERE invocation_id = NEW.invocation_id)
    BEGIN SELECT RAISE(ABORT, 'fixture storage failure'); END`)
  await expect(f.execute({ additionalDirectories: [f.stale] })).rejects.toThrow('The command outcome is unknown')
  await f.lease.markHazard('OWNED_PROCESS_CLEANUP_UNCONFIRMED')
  expect(f.database.prepare('SELECT reason FROM run_mutation_evidence').all()).toEqual([])
  expect(f.database.prepare('SELECT launch_state FROM run_mutation_executions').get()).toEqual({ launch_state: 'settled' })
  expect(f.read().calls).toMatchObject([{ execution: 'unknown', process: 'settlement-unconfirmed' }])
})

it('does not upgrade the same error after entering native dispatch, even without a process receipt', async () => {
  const f = await fixture()
  vi.mocked(runWindowsSandboxProcess).mockRejectedValueOnce(new ShellSandboxError('SANDBOX_UNAVAILABLE'))
  await expect(f.execute({})).rejects.toThrow('The command outcome is unknown')
  expect(runWindowsSandboxProcess).toHaveBeenCalledTimes(1)
  expect(f.events.at(-1)).toMatchObject({ kind: 'returned', result: { ok: false, code: 'SANDBOX_UNAVAILABLE' } })
  await f.lease.markHazard('OWNED_PROCESS_CLEANUP_UNCONFIRMED')
  expect(f.mutations.getInvocationSettlement(f.lease.invocationId)).toBe('unknown')
  expect(f.database.prepare('SELECT reason FROM run_mutation_evidence').all()).toEqual([])
  expect(f.read().calls).toMatchObject([{ execution: 'unknown', process: 'settlement-unconfirmed' }])
})
