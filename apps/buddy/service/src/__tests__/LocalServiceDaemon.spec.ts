import type { RuntimeRequestHandler } from '../../../shared/runtime/rpcPeer'
import type { ServiceLaunch } from '../../../shared/service/localServiceProtocol'
import { mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { createTemporaryDirectory } from '@buddy-tests/temporaryDirectories'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readCoreStartupRecord } from '../../../platform/service/privateStartupRecord'
import * as files from '../../../platform/service/serviceFiles'
import { ServiceRpcChannel } from '../../../platform/service/ServiceRpcChannel'
import { ServiceFrameError } from '../../../platform/service/SocketFrames'
import { Emitter } from '../../../shared/events/Emitter'
import { startLocalServiceDaemon } from '../LocalServiceDaemon'
import { startLocalServiceSupervisor } from '../LocalServiceSupervisor'
import { RuntimeRollbackError } from '../RuntimeRollbackError'

vi.mock('../validateServiceRelease', () => ({ validateServiceRelease: async () => 'installed_identity' }))

const fixture = vi.hoisted(() => ({
  servers: [] as any[],
  children: [] as any[],
  accesses: [] as string[],
  accessGate: undefined as Promise<void> | undefined,
  holdReady: false,
  windowsShell: false,
  hostShell: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' as string | undefined,
  phases: [] as string[],
  stopPublishFailure: false,
  failures: new Set<number>(),
  cleanupFailures: new Set<number>(),
  cleanup: undefined as Promise<void> | undefined,
  control: undefined as { execute: () => Promise<unknown>, waitForEffects: () => Promise<void> } | undefined,
  recovery: undefined as unknown,
  holdRecovery: false,
  retry: false,
  launchId: 'fa84d712-ba4e-4868-bb25-b756289ebe79',
  disposeFailure: false,
  disposeGate: undefined as Promise<void> | undefined,
  disposeCount: 0,
  unready: new Set<number>(),
  ownerReleased: false,
  disposed: false,
  suspended: 0,
  resumed: 0,
  resume: undefined as (() => Promise<void>) | undefined,
  initializing: false,
  initialize: undefined as Promise<void> | undefined,
  openDesktop: undefined as RuntimeRequestHandler | undefined,
}))

class Frames {
  readonly messages = new Emitter<unknown>(() => {})
  readonly closes = new Emitter<Error>(() => {})
  readonly onDidClose = this.closes.event
  opposite!: Frames
  closed = false
  readonly activity = { pendingWriteBytes: 0, pendingBinaryBytes: 0 }
  transport() {
    return {
      postMessage: (message: unknown) => this.opposite.messages.fire(message),
      subscribe: (listener: (message: unknown) => void) => this.messages.event(listener).dispose,
    }
  }

  close(error: Error) {
    if (this.closed)
      return
    this.closed = true
    this.closes.fire(error)
    this.opposite.close(error)
  }
}

vi.mock('../../../platform/ipc/localTransport', () => ({ localTransports: new Proxy({}, { get: () => (address: string) => ({ address }) }) }))
vi.mock('../../../platform/native/nativeHost', () => ({ createBuddyNativeEnvironment: () => ({}), resolveBuddyProcessControl: () => '/fixture/helper' }))
vi.mock('../platform/createRpcRuntimePlatform', () => ({ createRpcRuntimePlatform: () => ({}) }))
vi.mock('node:fs/promises', async original => ({
  ...await original<typeof import('node:fs/promises')>(),
  access: async (file: string) => {
    fixture.accesses.push(file)
    await fixture.accessGate
  },
}))
vi.mock('../../../platform/currentPlatform', async (original) => {
  const { currentPlatform } = await original<typeof import('../../../platform/currentPlatform')>()
  return { currentPlatform: {
    ...currentPlatform,
    get id() { return fixture.windowsShell ? 'win32' : currentPlatform.id },
    get shell() { return fixture.windowsShell ? 'powershell' : currentPlatform.shell },
  } }
})
vi.mock('../../../platform/windows/powerShell', () => ({
  resolveWindowsPowerShell: async () => { throw new Error('UNEXPECTED_SECOND_CORE_PROBE') },
}))
vi.mock('../../../platform/windows/runtimeGuard', () => ({ establishWindowsRuntimeGuard: async () => {} }))
vi.mock('../startServiceRuntime', () => ({ startServiceRuntime: async () => {
  fixture.initializing = true
  await fixture.initialize
  return {
    commands: fixture.control ? { control: fixture.control, identity: {} } : undefined,
    startMaintenance() {},
    async dispose() {
      fixture.disposeCount++
      await fixture.disposeGate
      if (fixture.disposeFailure)
        throw new Error('RUNTIME_DISPOSE_FAILED')
      fixture.disposed = true
    },
    async suspendPlatform() { fixture.suspended++ },
    async resumePlatform() {
      fixture.resumed++
      await fixture.resume?.()
    },
  }
} }))
vi.mock('../../../platform/service/ServiceProfileOwner', () => ({ ServiceProfileOwner: { acquire: async () => ({
  discovery: { protocol: 1, profileId: 'profile', serviceInstanceId: '09f1e2ae-4b53-4730-b4e9-160bd5b14da3', buildId: 'a'.repeat(64), sessionId: 'session', userId: 'user', managementEndpoint: '/fixture/management.sock', productEndpoint: '/fixture/product.sock', phase: 'starting' },
  managementSecret: 'b'.repeat(64),
  productSecret: 'c'.repeat(64),
  async publish(phase: string) {
    this.discovery.phase = phase
    if (fixture.stopPublishFailure && phase === 'stopping')
      throw new Error('ENOSPC')
    fixture.phases.push(phase)
  },
  async dispose() { fixture.ownerReleased = true },
}) } }))
vi.mock('../../../platform/service/LocalServiceServer', () => ({ LocalServiceServer: class {
  disposed = false
  readonly options: any
  constructor(options: any) {
    this.options = options
    fixture.servers.push(this)
  }

  unreferenced = false
  unref() { this.unreferenced = true }
  async listen() {}
  async dispose() { this.disposed = true }
} }))
vi.mock('../../../platform/service/ServiceChildProcess', () => ({ ServiceChildProcess: class {
  readonly ordinal = fixture.children.length
  readonly child = { pid: 9000 + this.ordinal }
  readonly exited: Promise<{ code: number, signal: null }>
  exit!: (code?: number) => void
  peer?: ServiceRpcChannel
  clean = false
  verifying = false
  holdExit = false
  stopReply?: Promise<unknown>
  stopAcknowledged = false
  readyHost!: (id?: string) => Promise<unknown>
  readonly env: NodeJS.ProcessEnv
  constructor(options: { env: NodeJS.ProcessEnv }) {
    this.env = options.env
    fixture.children.push(this)
    this.exited = new Promise(resolve => this.exit = (code = 1) => resolve({ code, signal: null }))
  }

  async ready(bootstrap: any) {
    if (bootstrap.failure) {
      fixture.recovery = bootstrap
      if (!fixture.holdRecovery)
        this.exit(fixture.retry ? 42 : 0)
      return
    }
    if (fixture.unready.has(this.ordinal))
      return
    if (fixture.failures.has(this.ordinal))
      throw new Error('PLATFORM_HOST_START_FAILED')
    const service = new Frames()
    const client = new Frames()
    service.opposite = client
    client.opposite = service
    this.peer = new ServiceRpcChannel(client as never)
    fixture.servers.find(server => server.options.endpoint.address === bootstrap.endpoint).options.connected(service)
    this.peer.onRequest('host.stop', () => {
      this.stopAcknowledged = true
      if (!this.holdExit)
        this.exit()
      return this.stopReply ?? { stopped: true }
    })
    this.peer.onRequest('host.openDesktop', (input, signal) => fixture.openDesktop?.(input, signal) ?? { visible: true })
    this.readyHost = (id = bootstrap.hostInstanceId) => this.peer!.request('host.ready', { hostInstanceId: id, launchId: fixture.launchId, windowsPowerShell: fixture.hostShell, preferences: { cacheWarming: 'off', codemode: 'off', codemodeWorkerLimit: 2, codemodeOverflow: 'wait', modelRetryLimit: 2, modelSnapshotAutoSync: false }, display: true, proxy: { httpProxy: 'http://127.0.0.1:10000', httpsProxy: 'http://127.0.0.1:10000', noProxy: '' } })
    if (!fixture.holdReady)
      await this.readyHost()
  }

  async stopAndVerify() {
    this.verifying = true
    await fixture.cleanup
    if (fixture.cleanupFailures.has(this.ordinal))
      throw new Error('SERVICE_CHILD_CLEANUP_UNCONFIRMED')
    this.clean = true
    this.exit()
    this.peer?.close(new Error('HOST_STOPPED'))
  }
} }))

const config: ServiceLaunch = {
  version: 1,
  profile: 'test',
  profileRoot: '/fixture/profile',
  resourcesRoot: resolve('/fixture/resources'),
  nodeExecutable: '/fixture/node',
  coreEntry: '/fixture/service.mjs',
  hostExecutable: '/fixture/host',
  hostArguments: [],
  releaseSetPath: '/fixture/release-set.json',
  buildId: 'a'.repeat(64),
  sessionId: 'session',
  userId: 'user',
  storageAuthority: 'sqlite',
}

let daemon: Awaited<ReturnType<typeof startLocalServiceDaemon>> | undefined
let exitCode: typeof process.exitCode
let environment: NodeJS.ProcessEnv
beforeEach(() => {
  exitCode = process.exitCode
  environment = { ...process.env }
  Object.assign(fixture, { control: undefined, recovery: undefined, holdRecovery: false, retry: false, accesses: [], accessGate: undefined, holdReady: false, windowsShell: false, hostShell: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe', servers: [], children: [], phases: [], stopPublishFailure: false, failures: new Set(), cleanupFailures: new Set(), cleanup: undefined, disposeFailure: false, disposeGate: undefined, disposeCount: 0, unready: new Set(), ownerReleased: false, disposed: false, suspended: 0, resumed: 0, resume: undefined, initializing: false, initialize: undefined, openDesktop: undefined })
})
afterEach(async () => {
  await daemon?.stop().catch(() => {})
  daemon = undefined
  process.exitCode = exitCode
  process.env = environment
  vi.restoreAllMocks()
})

const readyAgain = () => expect.poll(() => fixture.phases).toEqual(['starting', 'ready', 'recovering', 'ready'])

it('inspects only installation resources during Host authentication, then binds that Host shell before admission', async () => {
  fixture.holdReady = true
  fixture.windowsShell = true
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.stubEnv('LEXORA_BUDDY_HOME', 'original-home')
  vi.stubEnv('OPENAI_API_KEY', 'fixture-only')
  vi.stubEnv('PI_POWERSHELL_PATH', 'untrusted')
  const shutdown = new AbortController()
  const starting = startLocalServiceDaemon(config, { signal: shutdown.signal })
  void starting.catch(() => {})
  try {
    await expect.poll(() => log.mock.calls.some(([line]) => JSON.parse(String(line)).component === 'runtime.node_resources')).toBe(true)
    const child = fixture.children[0]
    expect(fixture.accesses.length).toBeGreaterThan(0)
    expect(fixture.accesses.every(file => file.startsWith(join(config.resourcesRoot, '/')))).toBe(true)
    expect(child.env).toMatchObject({ LEXORA_BUDDY_HOME: 'original-home', PI_POWERSHELL_PATH: 'untrusted' })
    expect(process.env).toMatchObject({ LEXORA_BUDDY_HOME: 'original-home', OPENAI_API_KEY: 'fixture-only', PI_POWERSHELL_PATH: 'untrusted' })
    expect(fixture.initializing).toBe(false)
    await expect(child.readyHost('09f1e2ae-4b53-4730-b4e9-160bd5b14da3')).rejects.toThrow()
    expect(process.env.PI_POWERSHELL_PATH).toBe('untrusted')
    await child.readyHost()
    daemon = await starting
    expect(process.env.LEXORA_BUDDY_HOME).toBe(join(config.profileRoot, 'buddy'))
    expect(process.env.OPENAI_API_KEY).toBeUndefined()
    expect(process.env.PI_POWERSHELL_PATH).toBe(fixture.hostShell)
    expect(fixture.phases).toEqual(['starting', 'ready'])
    const records = log.mock.calls.map(([line]) => JSON.parse(String(line)))
    const steps = records.filter(record => record.event === 'startup.step.completed').map(record => record.component)
    expect(steps.indexOf('runtime.node_resources')).toBeLessThan(steps.indexOf('runtime.host_handshake'))
    expect(steps.indexOf('runtime.host_handshake')).toBeLessThan(steps.indexOf('runtime.node_environment'))
  }
  finally {
    shutdown.abort()
    await starting.catch(() => {})
  }
})

it.each([undefined, 'pwsh.exe', 'C:\\arbitrary.exe', '\\\\.\\C:\\pwsh.exe'])('does not admit a Windows generation with an invalid shell pin (%#)', async (path) => {
  fixture.windowsShell = true
  fixture.hostShell = path
  vi.stubEnv('PI_POWERSHELL_PATH', 'untrusted')
  await expect(startLocalServiceDaemon(config)).rejects.toThrow('PLATFORM_HOST_SHELL_INVALID')
  expect(process.env.PI_POWERSHELL_PATH).toBe('untrusted')
  expect(fixture.initializing).toBe(false)
  expect(fixture.children[0].clean).toBe(true)
  expect(fixture.ownerReleased).toBe(true)
})

it('fails closed on a missing install resource before Host readiness and preserves the failed step', async () => {
  fixture.holdReady = true
  const io = Promise.withResolvers<void>()
  fixture.accessGate = io.promise
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  const starting = startLocalServiceDaemon(config)
  const failed = expect(starting).rejects.toThrow('SERVICE_RESOURCE_MISSING')
  await expect.poll(() => fixture.accesses.length).toBe(1)
  io.reject(new Error('ENOENT'))
  await failed
  expect(fixture.children[0].clean).toBe(true)
  expect(fixture.ownerReleased).toBe(true)
  expect(fixture.initializing).toBe(false)
  const failedSteps = log.mock.calls.map(([line]) => JSON.parse(String(line))).filter(step => step.event === 'startup.step.failed')
  expect(failedSteps.map(step => step.component)).toEqual(['runtime.node_resources', 'runtime.host_handshake'])
})

it('retains the last verified Core→Host boundary without attributing a bootstrap failure to a window', async () => {
  const profileRoot = await createTemporaryDirectory('lexora-core-bootstrap-')
  await mkdir(join(profileRoot, '.runtime'), { mode: 0o700 })
  fixture.failures.add(0)
  await expect(startLocalServiceDaemon({ ...config, profileRoot })).rejects.toThrow('PLATFORM_HOST_START_FAILED')
  await expect.poll(() => readCoreStartupRecord(profileRoot, config.buildId, { serviceInstanceId: '09f1e2ae-4b53-4730-b4e9-160bd5b14da3' })).toMatchObject({ version: 1, buildId: config.buildId, startedAt: expect.any(String), occurredAt: expect.any(String), pid: process.pid, hostPid: 9000, stage: 'host_bootstrap', outcome: 'failed', failure: { code: 'PLATFORM_HOST_START_FAILED' } })
  expect(fixture.ownerReleased).toBe(true)
})

it('holds the lease for an in-flight installation read on stop without launching post-gate work', async () => {
  const io = Promise.withResolvers<void>()
  fixture.accessGate = io.promise
  const shutdown = new AbortController()
  const starting = startLocalServiceDaemon(config, { signal: shutdown.signal })
  const cancelled = expect(starting).rejects.toThrow('SERVICE_STOPPING')
  await expect.poll(() => fixture.accesses.length).toBe(1)
  shutdown.abort()
  try {
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(fixture.ownerReleased).toBe(false)
    expect(fixture.initializing).toBe(false)
  }
  finally {
    io.resolve()
    await cancelled
  }
  expect(fixture.accesses).toHaveLength(1)
  expect(fixture.ownerReleased).toBe(true)
})

it('waits for the Windows host to exit after acknowledging restart and still requires job cleanup', async () => {
  fixture.windowsShell = true
  daemon = await startLocalServiceDaemon(config)
  const child = fixture.children[0]
  child.holdExit = true
  const guard = Promise.withResolvers<void>()
  fixture.cleanup = guard.promise
  const stopping = daemon.stop()
  try {
    await expect.poll(() => child.stopAcknowledged).toBe(true)
    expect(fixture.ownerReleased).toBe(false)
    expect(child.verifying).toBe(false)
    child.exit()
    await expect.poll(() => child.verifying).toBe(true)
    expect(fixture.ownerReleased).toBe(false)
  }
  finally {
    child.exit()
    guard.resolve()
    await stopping
  }
  expect(child.clean).toBe(true)
  expect(fixture.ownerReleased).toBe(true)
})

it.each([true, false])('drains even when the stopping record cannot be written (verified: %s)', async (verified) => {
  daemon = await startLocalServiceDaemon(config)
  fixture.stopPublishFailure = true
  if (!verified)
    fixture.cleanupFailures.add(0)
  if (verified)
    await daemon.stop()
  else
    await expect(daemon.stop()).rejects.toThrow('SERVICE_STOP_UNCONFIRMED')
  expect(fixture.disposeCount).toBe(1)
  expect(fixture.children[0].verifying).toBe(true)
  expect(fixture.ownerReleased).toBe(verified)
  expect(fixture.phases.includes('failed')).toBe(!verified)
})

it('does not treat a negative desktop cleanup reply as a lost acknowledgement', async () => {
  daemon = await startLocalServiceDaemon(config)
  const reply = Promise.withResolvers<void>()
  fixture.children[0].stopReply = reply.promise
  const result = expect(daemon.stop()).rejects.toThrow('SERVICE_STOP_UNCONFIRMED')
  await expect.poll(() => fixture.children[0].stopAcknowledged).toBe(true)
  reply.reject(new Error('HOST_DISPOSE_FAILED'))
  await result
  expect(fixture.children[0].clean).toBe(true)
  expect(fixture.phases.at(-1)).toBe('failed')
  expect(fixture.ownerReleased).toBe(false)
})

it.each([true, false])('requires verified cleanup after a lost desktop stop reply (verified: %s)', async (verified) => {
  fixture.windowsShell = true
  daemon = await startLocalServiceDaemon(config)
  const reply = Promise.withResolvers<void>()
  fixture.children[0].stopReply = reply.promise
  if (!verified)
    fixture.cleanupFailures.add(0)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const stopped = daemon.stop()
    const result = verified ? expect(stopped).resolves.toBeUndefined() : expect(stopped).rejects.toThrow('SERVICE_STOP_UNCONFIRMED')
    await vi.advanceTimersByTimeAsync(9_999)
    expect(fixture.ownerReleased).toBe(false)
    await vi.advanceTimersByTimeAsync(2)
    await result
    expect(fixture.children[0].verifying).toBe(true)
    expect(fixture.ownerReleased).toBe(verified)
    expect(fixture.phases.includes('failed')).toBe(!verified)
  }
  finally {
    reply.resolve()
    vi.useRealTimers()
  }
})

it('acknowledges a late Runtime drain exactly once and waits for Windows Job cleanup before releasing the profile', async () => {
  fixture.windowsShell = true
  daemon = await startLocalServiceDaemon(config)
  const child = fixture.children[0]
  const runtime = Promise.withResolvers<void>()
  const guard = Promise.withResolvers<void>()
  fixture.disposeGate = runtime.promise
  fixture.cleanup = guard.promise
  let acknowledgements = 0
  child.peer.onNotification((method: string) => {
    if (method === 'service.executionStopped') {
      acknowledgements++
      child.exit()
    }
  })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const expectedServiceInstanceId = daemon.discovery.serviceInstanceId
    await child.peer.request('service.exitDesktop', { expectedServiceInstanceId, reason: 'explicit', commandId: expectedServiceInstanceId })
    await new Promise<void>(resolve => setImmediate(resolve))
    const stopping = daemon.stop()
    await vi.advanceTimersByTimeAsync(20_001)
    expect(fixture.phases.at(-1)).toBe('stopping')
    expect(fixture.ownerReleased).toBe(false)
    expect(acknowledgements).toBe(0)
    runtime.resolve()
    await vi.advanceTimersByTimeAsync(12_001)
    expect(acknowledgements).toBe(1)
    expect(child.verifying).toBe(true)
    expect(fixture.ownerReleased).toBe(false)
    guard.resolve()
    await stopping
    expect(fixture.disposeCount).toBe(1)
    expect(fixture.ownerReleased).toBe(true)
    expect(fixture.servers.every(server => server.disposed)).toBe(true)
    expect(fixture.phases).not.toContain('failed')
  }
  finally {
    runtime.resolve()
    guard.resolve()
    child.exit()
    vi.useRealTimers()
  }
})

it.each([true, false])('bounds the caller but releases the lease only on actual late cleanup success (%s)', async (success) => {
  fixture.windowsShell = true
  daemon = await startLocalServiceDaemon(config)
  const gate = Promise.withResolvers<void>()
  fixture.cleanup = gate.promise
  if (!success)
    fixture.cleanupFailures.add(0)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const timedOut = expect(daemon.stop()).rejects.toThrow('SERVICE_STOP_UNCONFIRMED')
    await vi.advanceTimersByTimeAsync(45_001)
    await timedOut
    expect(fixture.ownerReleased).toBe(false)
    expect(fixture.servers[0].disposed).toBe(false)
    gate.resolve()
    if (success)
      await daemon.stop()
    else
      await expect(daemon.stop()).rejects.toThrow('SERVICE_STOP_UNCONFIRMED')
    expect(fixture.phases.includes('failed')).toBe(!success)
    expect(fixture.ownerReleased).toBe(success)
    expect(fixture.servers[0].disposed).toBe(success)
    expect(fixture.disposeCount).toBe(1)
  }
  finally {
    gate.resolve()
    vi.useRealTimers()
  }
})

function managementPeer() {
  const client = new Frames()
  const service = new Frames()
  client.opposite = service
  service.opposite = client
  fixture.servers[0].options.connected(service)
  return new ServiceRpcChannel(client as never)
}

it.each([false, true])('joins concurrent and late stop requests without re-entering disposed storage (cleanup failure: %s)', async (fail) => {
  const gate = Promise.withResolvers<void>()
  const admission = Promise.withResolvers<void>()
  const effects = vi.fn(async () => {})
  const execute = vi.fn(async () => {
    if (fixture.disposed)
      throw new Error('database is not open')
    await admission.promise
    return { receipt: { decision: 'accepted' } }
  })
  fixture.control = { execute, waitForEffects: effects }
  fixture.cleanup = gate.promise
  if (fail)
    fixture.cleanupFailures.add(0)
  daemon = await startLocalServiceDaemon(config)
  const peer = managementPeer()
  const child = fixture.children[0]
  const request = { expectedServiceInstanceId: daemon.discovery.serviceInstanceId, commandId: crypto.randomUUID(), reason: 'explicit' }
  try {
    const first = peer.request('service.stop', request)
    const second = child.peer.request('service.exitDesktop', { ...request, commandId: crypto.randomUUID() })
    const closing = child.peer.onNotification((method: string) => {
      if (method === 'service.executionStopped')
        child.exit()
    })
    admission.resolve()
    expect(await Promise.all([first, second])).toEqual([{ accepted: true }, { accepted: true }])
    await expect.poll(() => child.verifying).toBe(true)
    closing()
    expect(child.stopAcknowledged).toBe(false)
    expect(fixture.disposed).toBe(true)
    await expect(peer.request('service.stop', request)).resolves.toEqual({ accepted: true })
    await expect(child.peer.request('service.exitDesktop', { ...request, commandId: crypto.randomUUID() })).resolves.toEqual({ accepted: true, executionStopped: true })
    await expect(peer.request('service.stop', { ...request, expectedServiceInstanceId: crypto.randomUUID() })).rejects.toThrow()
    gate.resolve()
    if (fail) {
      await expect(daemon.stop()).rejects.toThrow('SERVICE_STOP_UNCONFIRMED')
      await expect(peer.request('service.stop', request)).rejects.toMatchObject({ data: { code: 'SERVICE_REQUIRES_RECOVERY' } })
    }
    else {
      await daemon.stop()
    }
    expect(execute).toHaveBeenCalledTimes(1)
    expect(effects).toHaveBeenCalledTimes(1)
    expect(fixture.ownerReleased).toBe(!fail)
  }
  finally {
    admission.resolve()
    gate.resolve()
    peer.close(new Error('TEST_FINISHED'))
  }
})

it('does not release a failed bootstrap writer or report verified cleanup when Runtime rollback failed', async () => {
  const profileRoot = await createTemporaryDirectory('lexora-core-rollback-')
  await mkdir(join(profileRoot, '.runtime'), { mode: 0o700 })
  const initialization = Promise.withResolvers<void>()
  fixture.initialize = initialization.promise
  const failed = expect(startLocalServiceDaemon({ ...config, profileRoot })).rejects.toThrow('SERVICE_STOP_UNCONFIRMED')
  await expect.poll(() => fixture.initializing).toBe(true)
  initialization.reject(new RuntimeRollbackError(Object.assign(new Error('private'), { code: 'EACCES' }), new Error('database close failed')))
  await failed
  expect(fixture.ownerReleased).toBe(false)
  expect(fixture.phases.at(-1)).toBe('failed')
  expect(fixture.children[0].clean).toBe(true)
  expect(fixture.servers[0].unreferenced).toBe(true)
  await expect.poll(() => readCoreStartupRecord(profileRoot, config.buildId, { serviceInstanceId: '09f1e2ae-4b53-4730-b4e9-160bd5b14da3' })).toMatchObject({
    failure: { code: 'EACCES' },
    cleanup: { outcome: 'failed', component: 'startup' },
  })
})

it('releases the profile without waiting for a stalled final diagnostic write', async () => {
  const profileRoot = await createTemporaryDirectory('lexora-core-diagnostic-')
  await mkdir(join(profileRoot, '.runtime'), { mode: 0o700 })
  const blocked = Promise.withResolvers<void>()
  const entered = Promise.withResolvers<void>()
  const write = files.writePrivateServiceJson
  vi.spyOn(files, 'writePrivateServiceJson').mockImplementation(async (file, value) => {
    if ((value as { cleanup?: { outcome?: string } }).cleanup?.outcome === 'verified') {
      entered.resolve()
      await blocked.promise
    }
    return write(file, value)
  })
  daemon = await startLocalServiceDaemon({ ...config, profileRoot })
  const stopped = daemon.stop()
  try {
    await entered.promise
    await expect.poll(() => fixture.ownerReleased).toBe(true)
    await stopped
  }
  finally { blocked.resolve() }
  await expect.poll(() => readCoreStartupRecord(profileRoot, config.buildId, { serviceInstanceId: daemon!.discovery.serviceInstanceId })).toMatchObject({ cleanup: { outcome: 'verified' } })
})

it('reports the first database startup failure to the waiting launcher even if cleanup fails', async () => {
  const profileRoot = await createTemporaryDirectory('lexora-core-startup-failure-')
  await mkdir(join(profileRoot, '.runtime'), { mode: 0o700 })
  const initialization = Promise.withResolvers<void>()
  const dispatched = Promise.withResolvers<void>()
  fixture.initialize = initialization.promise
  fixture.cleanupFailures.add(0)
  fixture.openDesktop = async (_raw, signal) => {
    dispatched.resolve()
    await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }))
  }
  const failed = expect(startLocalServiceDaemon({ ...config, profileRoot })).rejects.toThrow('SERVICE_STOP_UNCONFIRMED')
  await expect.poll(() => fixture.initializing).toBe(true)
  const peer = managementPeer()
  const expectedServiceInstanceId = '09f1e2ae-4b53-4730-b4e9-160bd5b14da3'
  const opening = peer.request('service.openDesktop', { expectedServiceInstanceId, intent: { kind: 'tasks' } })
  await dispatched.promise
  initialization.reject(Object.assign(new Error('sensitive path'), { code: 'ERR_SQLITE_ERROR', errcode: 776 }))
  const failure = { code: 'ERR_SQLITE_ERROR', sqliteCode: 776 }
  await expect(opening).resolves.toMatchObject({ accepted: false, reason: 'startup_failed', failure, hostLaunchId: fixture.launchId })
  await failed
  await expect.poll(() => readCoreStartupRecord(profileRoot, config.buildId, { serviceInstanceId: expectedServiceInstanceId })).toMatchObject({
    stage: 'runtime',
    outcome: 'failed',
    failure,
    serviceInstanceId: expectedServiceInstanceId,
    hostLaunchId: fixture.launchId,
    cleanup: { outcome: 'failed', component: 'host_cleanup' },
  })
  peer.close(new Error('TEST_FINISHED'))
})

it.each(['late', 'cancel', 'failed'])('keeps restart intent until verified cleanup, respecting shutdown and failures (%s)', async (mode) => {
  const profileRoot = await createTemporaryDirectory('lexora-restart-')
  const parent = crypto.randomUUID()
  const supervisor = startLocalServiceSupervisor(join(profileRoot, 'launch.json'), {
    config: { ...config, profileRoot },
    validation: { event: 'startup.step.completed', level: 'info' },
    parent,
  })
  await supervisor.ready
  const gate = Promise.withResolvers<void>()
  fixture.cleanup = gate.promise
  if (mode === 'failed')
    fixture.cleanupFailures.add(0)
  const child = fixture.children[0]
  fixture.openDesktop = async () => ({ accepted: true, visible: true, focused: false, uiReady: true, targetVisible: true })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const expectedServiceInstanceId = '09f1e2ae-4b53-4730-b4e9-160bd5b14da3'
    await expect(child.peer.request('service.restartDesktop', { expectedServiceInstanceId })).resolves.toEqual({ accepted: true })
    await new Promise<void>(resolve => setImmediate(resolve))
    await vi.advanceTimersByTimeAsync(45_001)
    expect(child.verifying).toBe(true)
    expect(fixture.ownerReleased).toBe(false)
    expect(fixture.children).toHaveLength(1)
    const cancelled = mode === 'cancel' ? supervisor.stop() : undefined
    vi.useRealTimers()
    gate.resolve()
    if (mode === 'late')
      await expect.poll(() => fixture.phases).toEqual(['starting', 'ready', 'stopping', 'starting', 'ready'])
    if (mode === 'failed') {
      await expect.poll(() => fixture.recovery).toMatchObject({ retry: false, failure: { code: 'SERVICE_STOP_UNCONFIRMED' } })
      expect(fixture.phases.at(-1)).toBe('failed')
      expect(fixture.ownerReleased).toBe(false)
    }
    if (cancelled) {
      await cancelled
      expect(fixture.children).toHaveLength(1)
    }
  }
  finally {
    vi.useRealTimers()
    gate.resolve()
    await supervisor.stop().catch(() => {})
  }
})

it('rejects overlapping restarts without blocking maintenance or a later restart', async () => {
  const profileRoot = await createTemporaryDirectory('lexora-restart-')
  const supervisor = startLocalServiceSupervisor(join(profileRoot, 'launch.json'), {
    config: { ...config, profileRoot },
    validation: { event: 'startup.step.completed', level: 'info' },
    parent: crypto.randomUUID(),
  })
  const expectedServiceInstanceId = '09f1e2ae-4b53-4730-b4e9-160bd5b14da3'
  const restart = (peer: ServiceRpcChannel) => peer.request('service.restartDesktop', { expectedServiceInstanceId })
  const busy = { data: { code: 'SERVICE_NOT_READY' } }
  const foreground = Promise.withResolvers<void>()
  fixture.holdRecovery = true
  fixture.openDesktop = async () => {
    await foreground.promise
    return { accepted: false, visible: false, focused: false, uiReady: false, targetVisible: false, reason: 'ui_not_ready' }
  }
  try {
    await supervisor.ready
    const first = fixture.children[0].peer
    await expect(restart(first)).resolves.toEqual({ accepted: true })
    await expect(restart(first)).rejects.toMatchObject(busy)
    await expect.poll(() => fixture.phases).toEqual(['starting', 'ready', 'stopping', 'starting', 'ready'])
    const next = fixture.children[1].peer
    await expect(restart(next)).rejects.toMatchObject(busy)
    foreground.resolve()
    await expect.poll(() => fixture.recovery).toMatchObject({ retry: true })
    await expect(restart(next)).rejects.toMatchObject(busy)
    fixture.children[2].exit(0)
    await new Promise<void>(resolve => setImmediate(resolve))

    const ticket = await next.request('service.beginMaintenance', { expectedServiceInstanceId, kind: 'restart' })
    await next.request('service.endMaintenance', ticket)
    fixture.openDesktop = () => ({ accepted: true, visible: true, focused: false, uiReady: true, targetVisible: true })
    await expect(restart(next)).resolves.toEqual({ accepted: true })
    await expect.poll(() => fixture.phases.slice(-3)).toEqual(['stopping', 'starting', 'ready'])
    expect(fixture.children).toHaveLength(4)
  }
  finally {
    foreground.resolve()
    await supervisor.stop()
  }
})

it.each(['retry', 'shutdown', 'refused'])('handles a foreground result after in-app reboot without starting a second writer (%s)', async (mode) => {
  const profileRoot = await createTemporaryDirectory('lexora-reopen-')
  const supervisor = startLocalServiceSupervisor(join(profileRoot, 'launch.json'), {
    config: { ...config, profileRoot },
    validation: { event: 'startup.step.completed', level: 'info' },
    parent: crypto.randomUUID(),
  })
  await supervisor.ready
  const expectedServiceInstanceId = '09f1e2ae-4b53-4730-b4e9-160bd5b14da3'
  const opened = Promise.withResolvers<void>()
  const refused = { accepted: false, visible: false, focused: false, uiReady: false, targetVisible: false }
  let requests = 0
  fixture.retry = mode === 'retry'
  fixture.openDesktop = async (raw, signal) => {
    requests++
    expect(raw).toEqual({ kind: 'tasks', foregroundLaunch: true })
    if (requests === 1) {
      if (mode === 'shutdown') {
        opened.resolve()
        await new Promise<void>(resolve => signal!.addEventListener('abort', () => resolve(), { once: true }))
      }
      if (mode === 'retry')
        return { ...refused, reason: 'ui_not_ready' }
      opened.resolve()
      return refused
    }
    opened.resolve()
    return { accepted: true, visible: true, focused: false, uiReady: true, targetVisible: true }
  }
  try {
    await fixture.children[0].peer.request('service.restartDesktop', { expectedServiceInstanceId })
    await opened.promise
    await expect.poll(() => fixture.phases.at(-1)).toBe('ready')
    if (fixture.retry)
      expect(fixture.recovery).toMatchObject({ retry: true, failure: { code: 'DESKTOP_OPEN_UI_NOT_READY' }, hostLaunchId: fixture.launchId })
  }
  finally {
    await supervisor.stop()
  }
  expect(requests).toBe(fixture.retry ? 2 : 1)
  expect(fixture.children).toHaveLength(fixture.retry ? 3 : 2)
  expect(fixture.phases).toEqual(['starting', 'ready', 'stopping', 'starting', 'ready', 'stopping'])
  expect(fixture.ownerReleased).toBe(true)
})

it('requires the current desktop to admit an installer exit without preemptively stopping the service', async () => {
  fixture.windowsShell = true
  daemon = await startLocalServiceDaemon(config)
  const client = new Frames()
  const service = new Frames()
  client.opposite = service
  service.opposite = client
  fixture.servers[0].options.connected(service)
  const peer = new ServiceRpcChannel(client as never)
  let busy = true
  let attempts = 0
  fixture.children[0].peer.onRequest('host.quitForInstall', () => {
    attempts++
    return { accepted: !busy }
  })
  const expectedServiceInstanceId = '09f1e2ae-4b53-4730-b4e9-160bd5b14da3'
  try {
    await expect(peer.request('service.quitForInstall', { expectedServiceInstanceId: 'another-service' })).rejects.toThrow()
    expect(attempts).toBe(0)
    await expect(peer.request('service.quitForInstall', { expectedServiceInstanceId })).resolves.toEqual({ accepted: false })
    expect(await peer.request('service.status', {})).toMatchObject({ phase: 'ready' })
    busy = false
    await expect(peer.request('service.quitForInstall', { expectedServiceInstanceId })).resolves.toEqual({ accepted: true })
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(fixture.phases).toEqual(['starting', 'ready'])
    expect(fixture.disposed).toBe(false)
  }
  finally { peer.close(new Error('TEST_FINISHED')) }
})

it('opens the startup window while Core initializes and waits for initialization before stopping', async () => {
  const initialization = Promise.withResolvers<void>()
  fixture.initialize = initialization.promise
  const starting = startLocalServiceDaemon(config)
  void starting.catch(() => {})
  let peer: ServiceRpcChannel | undefined
  try {
    await expect.poll(() => fixture.initializing).toBe(true)
    expect(fixture.phases).toEqual(['starting'])
    const client = new Frames()
    const service = new Frames()
    client.opposite = service
    service.opposite = client
    fixture.servers[0].options.connected(service)
    peer = new ServiceRpcChannel(client as never)
    const expectedServiceInstanceId = '09f1e2ae-4b53-4730-b4e9-160bd5b14da3'
    await expect(peer.request('service.openDesktop', { expectedServiceInstanceId, intent: { kind: 'settings' } })).rejects.toThrow('Lexora Buddy runtime request failed')
    await expect(peer.request('service.openDesktop', { expectedServiceInstanceId, intent: { kind: 'tasks' } })).resolves.toMatchObject({ visible: true })
    expect(fixture.phases).toEqual(['starting'])
    const dispatched = Promise.withResolvers<void>()
    fixture.openDesktop = async (_input, signal) => {
      dispatched.resolve()
      await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }))
    }
    const opening = peer.request('service.openDesktop', { expectedServiceInstanceId, intent: { kind: 'tasks' } })
    await dispatched.promise
    await expect(peer.request('service.stop', { expectedServiceInstanceId, reason: 'explicit', commandId: expectedServiceInstanceId })).resolves.toEqual({ accepted: true })
    await expect(opening).resolves.toMatchObject({ accepted: false, visible: false, reason: 'cancelled' })
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(fixture.ownerReleased).toBe(false)
  }
  finally {
    initialization.resolve()
    peer?.close(new Error('TEST_FINISHED'))
    daemon = await starting.catch(() => undefined)
  }
  expect(fixture.disposed).toBe(true)
  expect(fixture.ownerReleased).toBe(true)
  expect(fixture.phases).toEqual(['starting', 'stopping'])
})

it('cancels an unfinished Host handshake on supervisor shutdown without admitting product work', async () => {
  fixture.unready.add(0)
  const shutdown = new AbortController()
  const starting = startLocalServiceDaemon(config, { signal: shutdown.signal })
  const failed = expect(starting).rejects.toThrow('SERVICE_STOPPING')
  await expect.poll(() => fixture.children.length).toBe(1)
  shutdown.abort()
  await failed
  expect(fixture.children[0].clean).toBe(true)
  expect(fixture.initializing).toBe(false)
  expect(fixture.ownerReleased).toBe(true)
  expect(fixture.phases).toEqual(['starting', 'stopping'])
})

it('refuses a late Host connection while its cancelled generation drains', async () => {
  const cleanup = Promise.withResolvers<void>()
  fixture.cleanup = cleanup.promise
  fixture.unready.add(0)
  const shutdown = new AbortController()
  const starting = startLocalServiceDaemon(config, { signal: shutdown.signal })
  const cancelled = expect(starting).rejects.toThrow('SERVICE_STOPPING')
  await expect.poll(() => fixture.children.length).toBe(1)
  shutdown.abort()
  const server = fixture.servers.find(server => server.options.role === 'host')
  try {
    expect(() => server.options.connected(new Frames())).toThrow('PLATFORM_HOST_CHANGED')
    expect(fixture.ownerReleased).toBe(false)
  }
  finally {
    cleanup.resolve()
    await cancelled
  }
  expect(fixture.ownerReleased).toBe(true)
  expect(fixture.servers.every(server => server.disposed)).toBe(true)
})

it('keeps the lease if a Runtime that finished initializing after cancellation cannot dispose', async () => {
  const initialization = Promise.withResolvers<void>()
  fixture.initialize = initialization.promise
  fixture.disposeFailure = true
  const shutdown = new AbortController()
  const starting = startLocalServiceDaemon(config, { signal: shutdown.signal })
  const failed = expect(starting).rejects.toThrow('SERVICE_STOP_UNCONFIRMED')
  await expect.poll(() => fixture.initializing).toBe(true)
  shutdown.abort()
  initialization.resolve()
  await failed
  expect(fixture.ownerReleased).toBe(false)
  expect(fixture.phases.at(-1)).toBe('failed')
})

describe('local service host recovery', () => {
  it.each(['default', 'target', 'cancelled', 'second-loss'])('replays only one pending default open on a verified replacement (%s)', async (mode) => {
    daemon = await startLocalServiceDaemon(config)
    const peer = managementPeer()
    const dispatched = Promise.withResolvers<void>()
    const resumed = Promise.withResolvers<void>()
    fixture.resume = () => resumed.promise
    const abort = new AbortController()
    let calls = 0
    fixture.openDesktop = async (_input, signal) => {
      calls++
      if (calls === 1) {
        dispatched.resolve()
        await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }))
      }
      if (calls === 2 && mode === 'second-loss') {
        fixture.children[1].exit()
        await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }))
      }
      return { visible: true }
    }
    try {
      const opening = peer.request('service.openDesktop', {
        expectedServiceInstanceId: daemon.discovery.serviceInstanceId,
        intent: mode === 'target' ? { kind: 'settings' } : { kind: 'tasks' },
      }, 5000, abort.signal)
      void opening.catch(() => {})
      await dispatched.promise
      fixture.children[0].exit()
      await expect.poll(() => fixture.resumed).toBe(1)
      expect(calls).toBe(1)
      if (mode === 'cancelled')
        abort.abort()
      resumed.resolve()
      if (mode === 'default')
        await expect(opening).resolves.toMatchObject({ visible: true, hostLaunchId: fixture.launchId })
      else
        await expect(opening).rejects.toThrow()
      await expect.poll(() => fixture.phases.at(-1)).toBe('ready')
      expect(calls).toBe(mode === 'default' || mode === 'second-loss' ? 2 : 1)
      expect(fixture.children[0].clean).toBe(true)
    }
    finally {
      resumed.resolve()
      peer.close(new Error('TEST_FINISHED'))
    }
  })

  it.each(['process', 'socket'])('recovers exactly once when %s loss arrives first', async (first) => {
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {})
    daemon = await startLocalServiceDaemon(config)
    stderr.mockClear()
    const original = fixture.children[0]
    if (first === 'process')
      original.exit()
    else
      original.peer.close(new ServiceFrameError('SERVICE_WRITE_QUEUE_LIMIT', 128))
    await readyAgain()
    expect(fixture.children).toHaveLength(2)
    expect(fixture.suspended).toBe(1)
    expect(fixture.resumed).toBe(1)
    expect(original.clean).toBe(true)
    expect(fixture.ownerReleased).toBe(false)
    expect(process.exitCode).toBe(exitCode)
    const records = stderr.mock.calls.map(([line]) => JSON.parse(String(line)))
    const exit = expect.objectContaining({ event: 'platform_host.process_exited', hostPid: 9000, exit: { code: 1, signal: null } })
    const recovered = expect.objectContaining({ event: 'platform_host.recovered', attempt: 1 })
    expect(records).toEqual(first === 'process'
      ? [exit, recovered]
      : [
          expect.objectContaining({
            event: 'platform_host.connection_closed',
            hostPid: 9000,
            rpcDisconnect: expect.objectContaining({ reason: 'SERVICE_WRITE_QUEUE_LIMIT', frameBytes: 128 }),
          }),
          exit,
          recovered,
        ])
    expect(records.at(-1).previousGeneration).toBe(records[0].generation)
    original.exit()
    await Promise.resolve()
    expect(fixture.children).toHaveLength(2)
  })

  it('pins the replacement Host’s own validated shell before resuming without repeating installation checks', async () => {
    fixture.windowsShell = true
    daemon = await startLocalServiceDaemon(config)
    const reads = fixture.accesses.length
    fixture.hostShell = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
    fixture.resume = async () => {
      expect(process.env.PI_POWERSHELL_PATH).toBe(fixture.hostShell)
    }
    fixture.children[0].exit()
    await readyAgain()
    expect(fixture.accesses).toHaveLength(reads)
  })

  it('retries a replacement only after its cleanup is confirmed', async () => {
    fixture.failures.add(1)
    daemon = await startLocalServiceDaemon(config)
    fixture.children[0].exit()
    await readyAgain()
    expect(fixture.children).toHaveLength(3)
    expect(fixture.children.slice(0, 2).every(child => child.clean)).toBe(true)
    expect(fixture.resumed).toBe(1)
    expect(fixture.disposed).toBe(false)
  })

  it('releases the profile and fails the process after three unsuccessful replacements', async () => {
    fixture.failures = new Set([1, 2, 3])
    daemon = await startLocalServiceDaemon(config)
    fixture.children[0].exit()
    await expect.poll(() => process.exitCode).toBe(1)
    expect(fixture.children).toHaveLength(4)
    expect(fixture.children.every(child => child.clean)).toBe(true)
    expect(fixture.servers.every(server => server.disposed)).toBe(true)
    expect(fixture.disposed).toBe(true)
    expect(fixture.ownerReleased).toBe(true)
    expect(fixture.phases).toEqual(['starting', 'ready', 'recovering', 'stopping'])
  })

  it('retains the lease and stops replacement attempts when cleanup is unconfirmed', async () => {
    fixture.failures.add(1)
    fixture.cleanupFailures.add(1)
    daemon = await startLocalServiceDaemon(config)
    fixture.children[0].exit()
    await expect.poll(() => fixture.phases.at(-1)).toBe('failed')
    await expect(daemon.stop()).rejects.toThrow('SERVICE_STOP_UNCONFIRMED')
    expect(fixture.children).toHaveLength(2)
    expect(fixture.ownerReleased).toBe(false)
    expect(process.exitCode).toBe(exitCode)
  })

  it('does not publish ready when a replacement disconnects while the runtime resumes', async () => {
    fixture.resume = async () => {
      fixture.children.at(-1).peer.close(new Error('CONNECTION_LOST'))
    }
    daemon = await startLocalServiceDaemon(config)
    fixture.children[0].exit()
    await expect.poll(() => process.exitCode).toBe(1)
    expect(fixture.phases).toEqual(['starting', 'ready', 'recovering', 'stopping'])
    expect(fixture.ownerReleased).toBe(true)
  })

  it('cancels a replacement readiness wait before awaiting recovery during shutdown', async () => {
    fixture.unready.add(1)
    daemon = await startLocalServiceDaemon(config)
    fixture.children[0].exit()
    await expect.poll(() => fixture.children.length).toBe(2)
    await daemon.stop()
    expect(fixture.children.every(child => child.clean)).toBe(true)
    expect(fixture.servers.every(server => server.disposed)).toBe(true)
    expect(fixture.ownerReleased).toBe(true)
    expect(fixture.phases).toEqual(['starting', 'ready', 'recovering', 'stopping'])
    expect(fixture.resumed).toBe(0)
    expect(process.exitCode).toBe(exitCode)
  }, 2000)

  it('keeps the lease when a cancelled replacement cannot confirm child cleanup', async () => {
    fixture.unready.add(1)
    fixture.cleanupFailures.add(1)
    daemon = await startLocalServiceDaemon(config)
    fixture.children[0].exit()
    await expect.poll(() => fixture.children.length).toBe(2)
    await expect(daemon.stop()).rejects.toThrow('SERVICE_STOP_UNCONFIRMED')
    expect(fixture.ownerReleased).toBe(false)
    expect(fixture.children).toHaveLength(2)
  }, 2000)

  it('does not launch a replacement after shutdown starts during recovery', async () => {
    daemon = await startLocalServiceDaemon(config)
    fixture.children[0].exit()
    await Promise.resolve()
    await daemon.stop()
    expect(fixture.children).toHaveLength(1)
    expect(fixture.ownerReleased).toBe(true)
    expect(process.exitCode).toBe(exitCode)
  })
})
