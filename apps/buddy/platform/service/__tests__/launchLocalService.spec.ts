import type { ServiceDiscovery } from '../../../shared/service/localServiceProtocol'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { createTemporaryDirectory } from '@buddy-tests/temporaryDirectories'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { storageBootstrapRoot } from '../../storage/StorageLocationStore'
import { acquireStorageRootLease } from '../../storage/StorageRootLease'
import { prepareLocalServiceLauncher } from '../launchLocalService'
import { createPrivateStartupRecord, readCoreStartupRecord } from '../privateStartupRecord'
import { readPrivateServiceJson, writePrivateServiceJson } from '../serviceFiles'

const f = vi.hoisted(() => ({ inspect: vi.fn(), connect: vi.fn(), activate: vi.fn() }))
vi.mock('../releaseActivation', () => ({
  readRuntimeRelease: async () => ({ serviceResources: 'resources', nodeExecutable: process.execPath, coreEntry: 'service.mjs', file: 'release.json', manifest: { buildId: 'a'.repeat(64) } }),
  activateRuntimeRelease: async () => 'installed_identity',
}))
vi.mock('../releaseSet', () => ({ assertReleaseGeneration: async () => {} }))
vi.mock('../SessionServiceRegistration', () => ({
  readServiceSession: async () => ({ userId: 'user', sessionId: 'session' }),
  SessionServiceRegistration: class { start = f.activate },
}))
vi.mock('../../native/nativeHost', () => ({ resolveBuddyProcessControl: () => 'helper' }))
vi.mock('../../filesystem/privateDirectories', () => ({ ensurePrivateDirectories: async () => {}, ensurePrivateDirectoriesSync: () => {} }))
vi.mock('../serviceProcessIdentity', () => ({ readServiceProcessIdentity: f.inspect }))
vi.mock('../connectLocalService', () => ({ connectLocalService: f.connect }))

const identity = { pid: 1234, startIdentity: 'original', executable: process.execPath }
beforeEach(() => {
  f.activate.mockReset().mockResolvedValue('started')
  f.inspect.mockReset().mockResolvedValue(identity)
  f.connect.mockReset().mockResolvedValue({ frames: { transport: () => ({ subscribe: () => () => {} }), onDidClose: () => {}, close: () => {} } })
})

afterEach(() => {
  vi.restoreAllMocks()
})

async function fixture(phase: ServiceDiscovery['phase']) {
  const root = await createTemporaryDirectory('service-launch-')
  const launcher = await prepareLocalServiceLauncher('release.json', root, 'launch', fs)
  const directory = join(root, '.runtime')
  await mkdir(directory, { mode: 0o700 })
  const record: ServiceDiscovery = {
    protocol: 1,
    profileId: 'profile',
    serviceInstanceId: randomUUID(),
    buildId: 'a'.repeat(64),
    sessionId: 'session',
    userId: 'user',
    managementEndpoint: 'management',
    productEndpoint: 'product',
    phase,
    process: identity,
  }
  const file = join(directory, 'service.json')
  await writePrivateServiceJson(file, record)
  await writePrivateServiceJson(join(directory, 'local-client.json'), { version: 1, serviceInstanceId: record.serviceInstanceId, managementSecret: 'b'.repeat(64), productSecret: 'c'.repeat(64) })
  const connect = (waitForDiscovery = false) => launcher.connect({ profile: 'test', profileRoot: root, hostExecutable: process.execPath, hostArguments: [], storageAuthority: 'sqlite', leaseDirectory: join(root, 'locks'), connectDuringStartup: true, waitForDiscovery })
  return { record, file, connect, root, launcher }
}

it.each(['failed', 'cancelled'] as const)('recognizes a short-lived Core only for its own launch (%s)', async (outcome) => {
  const root = join(await createTemporaryDirectory('service-early-'), 'profile')
  const directory = join(root, '.runtime')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  await mkdir(join(storageBootstrapRoot(root), 'service'), { recursive: true, mode: 0o700 })
  const parentOperationId = randomUUID()
  const launcher = await prepareLocalServiceLauncher('release.json', root, 'launch', fs, parentOperationId)
  const write = createPrivateStartupRecord(directory, 'core', 'a'.repeat(64))
  await write('runtime', 'failed', { parentOperationId: randomUUID(), serviceInstanceId: randomUUID() }, { code: 'STORAGE_DATABASE_NEWER' })
  const clock = Date.now()
  let elapsed = 0
  vi.spyOn(Date, 'now').mockImplementation(() => clock + elapsed)
  const launch = launcher.start!({ profileRoot: root, profile: 'test', leaseDirectory: join(root, 'locks'), storageAuthority: 'sqlite', hostExecutable: process.execPath, hostArguments: [], connectDuringStartup: true })
  const result = expect(launch).rejects.toMatchObject(outcome === 'failed' ? { code: 'ERR_SQLITE_ERROR', errcode: 776 } : { message: 'SERVICE_START_CANCELLED' })
  await expect.poll(async () => readdir(join(storageBootstrapRoot(root), 'service'))).toContain('launch.json')
  elapsed = 1200
  await new Promise(resolve => setTimeout(resolve, 350))
  await write('runtime', outcome, { parentOperationId, serviceInstanceId: randomUUID() }, outcome === 'failed' ? { code: 'ERR_SQLITE_ERROR', sqliteCode: 776 } : undefined)
  elapsed = 2700
  await result
})

it.each(['pending', 'consumed', 'superseded'])('rechecks an exiting session entry only for its own unconsumed activation (%s)', async (mode) => {
  const { record, root, launcher, file } = await fixture('starting')
  await rm(file)
  const directory = join(storageBootstrapRoot(root), 'service')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const launch = join(directory, 'launch.json')
  const activated = Promise.withResolvers<void>()
  f.activate.mockImplementationOnce(async () => {
    const initial = await readPrivateServiceJson(launch) as { launcherVerification?: { operationId: string } }
    if (mode === 'consumed')
      delete initial.launcherVerification
    if (mode === 'superseded')
      initial.launcherVerification!.operationId = randomUUID()
    await writePrivateServiceJson(launch, initial)
    activated.resolve()
    return 'pending'
  }).mockImplementationOnce(async () => {
    await writePrivateServiceJson(file, record)
    return 'started'
  })
  const clock = Date.now()
  let elapsed = 0
  vi.spyOn(Date, 'now').mockImplementation(() => clock + elapsed)
  const opening = launcher.start!({ profileRoot: root, profile: 'test', leaseDirectory: join(root, 'locks'), storageAuthority: 'sqlite', hostExecutable: process.execPath, hostArguments: [], connectDuringStartup: true })
  await activated.promise
  await new Promise(resolve => setTimeout(resolve, 50))
  elapsed = 1500
  if (mode !== 'pending') {
    await new Promise(resolve => setTimeout(resolve, 450))
    await writePrivateServiceJson(file, record)
  }
  const connection = await opening
  expect(connection?.discovery.serviceInstanceId).toBe(record.serviceInstanceId)
  expect(f.activate).toHaveBeenCalledTimes(mode === 'pending' ? 2 : 1)
  connection?.peer.close(new Error('TEST_FINISHED'))
})

it('keeps a late terminal record from replacing its successor’s startup result', async () => {
  const root = await createTemporaryDirectory('service-diagnostic-')
  const directory = join(root, '.runtime')
  await mkdir(directory, { mode: 0o700 })
  const buildId = 'a'.repeat(64)
  const previous = { serviceInstanceId: randomUUID(), parentOperationId: randomUUID() }
  const next = { serviceInstanceId: randomUUID(), parentOperationId: randomUUID() }
  await createPrivateStartupRecord(directory, 'core', buildId)('runtime', 'failed', next, { code: 'EACCES' })
  await createPrivateStartupRecord(directory, 'core', buildId)('host_handshake', 'ready', { ...previous, cleanup: { outcome: 'verified' } })
  await expect(readCoreStartupRecord(root, buildId, next)).resolves.toMatchObject({ ...next, failure: { code: 'EACCES' } })
  await expect(readCoreStartupRecord(root, buildId, { parentOperationId: next.parentOperationId })).resolves.toMatchObject(next)
  await expect(readCoreStartupRecord(root, buildId, { serviceInstanceId: randomUUID() })).resolves.toBeUndefined()
})

it('waits for a contended owner to publish and authenticates the discovered instance', async () => {
  const { file, record, connect } = await fixture('starting')
  await rm(file)
  expect(await connect()).toBeNull()
  const connecting = connect(true)
  await new Promise(resolve => setTimeout(resolve, 160))
  await writePrivateServiceJson(file, record)
  const connection = await connecting
  expect(connection?.discovery.serviceInstanceId).toBe(record.serviceInstanceId)
  expect(f.inspect).toHaveBeenCalledTimes(1)
  connection?.peer.close(new Error('TEST_FINISHED'))
})

it('allows cold start once an exiting owner removes its discovery record', async () => {
  const { file, connect } = await fixture('stopping')
  f.inspect.mockImplementationOnce(async () => {
    await rm(file)
    return identity
  })
  await expect(connect()).resolves.toBeNull()
  expect(f.connect).not.toHaveBeenCalled()
})

it.each(['recovering', 'maintenance'] as const)('reattaches after %s without entering storage bootstrap', async (phase) => {
  const { file, record, connect } = await fixture(phase)
  f.inspect.mockImplementationOnce(async () => {
    await writePrivateServiceJson(file, { ...record, phase: 'ready' })
    return identity
  })
  const connection = await connect()
  expect(connection?.discovery.phase).toBe('ready')
  expect(f.inspect).toHaveBeenCalledTimes(2)
  expect(f.connect).toHaveBeenCalledWith('management', expect.objectContaining({ serviceInstanceId: record.serviceInstanceId, role: 'management' }))
  connection?.peer.close(new Error('TEST_FINISHED'))
})

it.each([['stopping', 'SERVICE_STOPPING'], ['maintenance', 'SERVICE_MAINTENANCE'], ['recovering', 'SERVICE_RECOVERING'], ['failed', 'SERVICE_REQUIRES_RECOVERY']] as const)('reports a verified %s owner without entering storage bootstrap', async (phase, code) => {
  const { connect } = await fixture(phase)
  const now = Date.now()
  f.inspect.mockImplementationOnce(() => {
    vi.spyOn(Date, 'now').mockReturnValue(now + 10_000)
    return Promise.resolve(identity)
  })
  await expect(connect()).rejects.toMatchObject({ message: code, details: { phase, pid: identity.pid } })
  expect(f.connect).not.toHaveBeenCalled()
})

it('distinguishes real lease contention from SQLite errors opening the lease', async () => {
  const root = await createTemporaryDirectory('service-lease-')
  const directory = join(root, 'locks')
  await mkdir(directory)
  const release = acquireStorageRootLease(root, directory)
  try {
    expect(() => acquireStorageRootLease(root, directory)).toThrow('STORAGE_ROOT_IN_USE')
  }
  finally { release() }
  const [file] = await readdir(directory)
  await writeFile(join(directory, file!), 'invalid'.repeat(100))
  expect(() => acquireStorageRootLease(root, directory)).toThrow(expect.objectContaining({ code: 'ERR_SQLITE_ERROR', errcode: 26 }))
})

it('does not attribute a stale failed record to a reused PID', async () => {
  const { connect } = await fixture('failed')
  f.inspect.mockResolvedValue({ ...identity, startIdentity: 'another-process' })
  await expect(connect()).resolves.toBeNull()
  expect(f.connect).not.toHaveBeenCalled()
})

it('checks the session again if an exiting instance is replaced during the wait', async () => {
  const { connect, record, file } = await fixture('stopping')
  f.inspect.mockImplementationOnce(async () => {
    await writePrivateServiceJson(file, { ...record, phase: 'ready', sessionId: 'other', serviceInstanceId: randomUUID() })
    return identity
  })
  await expect(connect()).rejects.toThrow('SERVICE_RUNNING_DIFFERENT_RELEASE_OR_SESSION')
  expect(f.connect).not.toHaveBeenCalled()
})
