import type { ApplicationDiagnostic } from '../../shared/diagnostics/applicationDiagnostic'
import type { ServiceDiscovery, ServiceLaunch } from '../../shared/service/localServiceProtocol'
import type { ReleaseFileSystem } from './releaseSet'
import type { ServiceSession } from './SessionServiceRegistration'
import { randomUUID } from 'node:crypto'
import { mkdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { serviceDiscoverySchema, serviceIdentitySchema, serviceLaunchSchema } from '../../shared/service/localServiceProtocol'
import { ensurePrivateDirectories } from '../filesystem/privateDirectories'
import { resolveBuddyProcessControl } from '../native/nativeHost'
import { storageBootstrapRoot } from '../storage/StorageLocationStore'
import { connectLocalService } from './connectLocalService'
import { readCoreStartupRecord } from './privateStartupRecord'
import { activateRuntimeRelease, readRuntimeRelease } from './releaseActivation'
import { assertReleaseGeneration } from './releaseSet'
import { readPrivateServiceJson, writePrivateServiceJson } from './serviceFiles'
import { readServiceProcessIdentity, waitForServiceProcessExit } from './serviceProcessIdentity'
import { ServiceRpcChannel } from './ServiceRpcChannel'
import { measureServiceStartupStep } from './serviceStartupStep'
import { readServiceSession, SessionServiceRegistration } from './SessionServiceRegistration'

export interface LocalServiceLaunchOptions {
  profileRoot: string
  defaultRoot?: string
  profile: ServiceLaunch['profile']
  hostExecutable: string
  hostArguments: string[]
  leaseDirectory: string
  storageAuthority: ServiceLaunch['storageAuthority']
  connectDuringStartup?: boolean
  waitForDiscovery?: boolean
}

interface Installation { release: Awaited<ReturnType<typeof readRuntimeRelease>>, session: ServiceSession }

export async function prepareLocalServiceLauncher(releasePath: string, defaultRoot: string, intent: 'launch' | 'quit_for_install', fileSystem: ReleaseFileSystem, parentOperationId: string = randomUUID()) {
  const inspect = async (): Promise<Installation> => {
    const [release, session] = await Promise.all([readRuntimeRelease(releasePath, fileSystem), readServiceSession()])
    return { release, session }
  }
  if (intent === 'quit_for_install') {
    const installation = await inspect()
    return { connect: (options: LocalServiceLaunchOptions) => launchLocalService(options, installation, 'connect') }
  }
  const { value, record } = await measureServiceStartupStep('launcher.installation_gate', parentOperationId, async () => {
    const installation = await inspect()
    const releaseCheck = await activateRuntimeRelease(installation.release, defaultRoot, installation.session.userId, fileSystem)
    return { ...installation, releaseCheck }
  }, ({ releaseCheck }) => ({ releaseCheck }))
  return { buildId: value.release.manifest.buildId, connect: (options: LocalServiceLaunchOptions) => launchLocalService(options, value, 'connect'), start: (options: LocalServiceLaunchOptions) => launchLocalService(options, value, 'start', record) }
}

async function launchLocalService(options: LocalServiceLaunchOptions, { release, session }: Installation, action: 'connect' | 'start', launcherVerification?: ApplicationDiagnostic) {
  const { serviceResources: resourcesRoot, privateDirectoriesExecutable } = release
  await assertReleaseGeneration(release)
  const native = { serviceResourcesRoot: resourcesRoot }
  const launcher = resolveBuddyProcessControl(native)
  if (!launcher)
    throw new Error('SERVICE_LAUNCHER_UNAVAILABLE')
  await ensurePrivateDirectories([options.profileRoot], privateDirectoriesExecutable)
  const root = await realpath(options.profileRoot)
  const directory = join(root, '.runtime')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  await ensurePrivateDirectories([directory], privateDirectoriesExecutable)
  const config = serviceLaunchSchema.parse({
    version: 1,
    profileRoot: root,
    defaultRoot: await realpath(options.defaultRoot ?? root),
    profile: options.profile,
    ...session,
    resourcesRoot,
    nodeExecutable: release.nodeExecutable,
    coreEntry: release.coreEntry,
    releaseSetPath: release.file,
    buildId: release.manifest.buildId,
    hostExecutable: await realpath(options.hostExecutable),
    hostArguments: options.hostArguments,
    storageAuthority: options.storageAuthority,
    leaseDirectory: options.leaseDirectory,
    privateDirectoriesExecutable,
  })
  const existing = await findLiveService(directory, config, launcher, options.connectDuringStartup, Date.now() + 5_000, options.waitForDiscovery)
  if (existing || action === 'connect')
    return existing
  const launchDirectory = join(storageBootstrapRoot(config.defaultRoot!), 'service')
  await ensurePrivateDirectories([launchDirectory], privateDirectoriesExecutable)
  const path = join(launchDirectory, 'launch.json')
  await writePrivateServiceJson(path, { ...config, launcherVerification })
  const registration = new SessionServiceRegistration(config, path, launcher)
  let activationPending = await registration.start() === 'pending'
  const deadline = Date.now() + 120_000
  let retryDelay = 1000
  let nextActivation = Date.now() + retryDelay
  let nextEvidence = Date.now() + 1000
  while (Date.now() < deadline) {
    const connected = await findLiveService(directory, config, launcher, options.connectDuringStartup, deadline)
    if (connected)
      return connected
    // A short-lived Core can exit between two discovery polls. Only the
    // matching launch may explain this attempt; evidence never authorizes access.
    if (options.connectDuringStartup && launcherVerification?.parentOperationId && Date.now() >= nextEvidence) {
      nextEvidence = Date.now() + 1000
      const record = await readCoreStartupRecord(root, config.buildId, { parentOperationId: launcherVerification.parentOperationId })
      if (record?.outcome === 'cancelled')
        throw new Error('SERVICE_START_CANCELLED')
      if (record?.failure)
        throw Object.assign(new Error(record.failure.code), { code: record.failure.code, errcode: record.failure.sqliteCode })
    }
    // A registered process can outlive its lease while flushing diagnostics.
    // The supervisor consumes launcherVerification before opening the profile.
    // Never resubmit a consumed request or one superseded by another launcher.
    if (activationPending && launcherVerification?.operationId && Date.now() >= nextActivation) {
      const pending = serviceLaunchSchema.safeParse(await readPrivateServiceJson(path).catch(() => undefined)).data
      activationPending = false
      if (pending?.launcherVerification?.operationId === launcherVerification.operationId && pending.buildId === config.buildId && pending.profileRoot === root) {
        await assertReleaseGeneration(release)
        activationPending = await registration.start() === 'pending'
        retryDelay *= 2
        nextActivation = Date.now() + retryDelay
      }
    }
    await delay(250)
  }
  throw new Error('SERVICE_START_TIMEOUT')
}

function serviceLaunchError(code: string, details: { pid: number, phase: ServiceDiscovery['phase'], serviceInstanceId: string }) {
  return Object.assign(new Error(code), { details })
}

async function findLiveService(directory: string, config: ServiceLaunch, helper: string, connectDuringStartup = false, deadline = Date.now() + 5_000, waitForDiscovery = false) {
  const path = join(directory, 'service.json')
  let waiting: ServiceDiscovery | undefined
  for (;;) {
    let current: ServiceDiscovery
    try {
      current = serviceDiscoverySchema.parse(await readPrivateServiceJson(path))
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        // Only a contended lease is evidence that another launcher may be
        // between acquiring the profile and publishing its management socket.
        if (!waitForDiscovery || Date.now() >= deadline)
          return null
        await delay(125)
        continue
      }
      // A phase publication can replace the record between lstat and open.
      if (!(error instanceof Error) || error.message !== 'SERVICE_PRIVATE_FILE_CHANGED' || Date.now() >= deadline)
        throw error
      await delay(250)
      continue
    }
    // Poll the private record, not a new native process on every tick. Recheck
    // OS identity before connecting, reporting a PID or deciding the owner left.
    if (waiting?.serviceInstanceId === current.serviceInstanceId && waiting.phase === current.phase && Date.now() < deadline) {
      await delay(250)
      continue
    }
    const actual = await readServiceProcessIdentity(current.process.pid, helper).catch(error => ['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '') || (error as Error).message === 'SERVICE_PROCESS_CHANGED' ? null : Promise.reject(error))
    if (!actual || actual.startIdentity !== current.process.startIdentity || actual.executable !== current.process.executable) {
      if (!waitForDiscovery || Date.now() >= deadline)
        return null
      waiting = current
      continue
    }
    const details = { pid: actual.pid, phase: current.phase, serviceInstanceId: current.serviceInstanceId }
    if (current.buildId !== config.buildId || current.sessionId !== config.sessionId || current.userId !== config.userId || actual.executable !== config.nodeExecutable)
      throw serviceLaunchError('SERVICE_RUNNING_DIFFERENT_RELEASE_OR_SESSION', details)
    if (current.phase === 'failed')
      throw serviceLaunchError('SERVICE_REQUIRES_RECOVERY', details)
    if (current.phase === 'ready' || (connectDuringStartup && current.phase === 'starting'))
      return connectVerifiedService(directory, current, helper)
    if (Date.now() >= deadline) {
      const codes = { starting: 'SERVICE_START_TIMEOUT', stopping: 'SERVICE_STOPPING', maintenance: 'SERVICE_MAINTENANCE', recovering: 'SERVICE_RECOVERING' }
      throw serviceLaunchError(codes[current.phase], details)
    }
    waiting = current
    await delay(250)
  }
}

async function connectVerifiedService(directory: string, current: ServiceDiscovery, helper: string) {
  const credentials = z.object({ version: z.literal(1), serviceInstanceId: z.literal(current.serviceInstanceId), managementSecret: z.string().regex(/^[a-f0-9]{64}$/), productSecret: z.string().regex(/^[a-f0-9]{64}$/) }).strict().parse(await readPrivateServiceJson(join(directory, 'local-client.json')))
  const identity = serviceIdentitySchema.strip().parse(current)
  const connection = await connectLocalService(current.managementEndpoint, { ...identity, type: 'hello', role: 'management', secret: credentials.managementSecret })
  return { discovery: current, peer: new ServiceRpcChannel(connection.frames), waitForExit: () => waitForServiceProcessExit(current.process, helper) }
}
