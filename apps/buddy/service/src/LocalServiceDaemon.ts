import type { StartupFailure } from '../../platform/service/serviceStartupFailure'
import type { ApplicationDiagnostic } from '../../shared/diagnostics/applicationDiagnostic'
import type { DesktopOpenIntent, ServiceLaunch, serviceRuntimeStateSchema } from '../../shared/service/localServiceProtocol'
import type { startServiceRuntime } from './startServiceRuntime'
import { randomBytes, randomUUID } from 'node:crypto'
import { dirname, join, win32 } from 'node:path'
import process from 'node:process'
import { z } from 'zod'
import { currentPlatform } from '../../platform/currentPlatform'
import { localTransports } from '../../platform/ipc/localTransport'
import { RuntimeRemoteError, RuntimeRequestTimeoutError } from '../../platform/ipc/runtimeRpcPeer'
import { createBuddyNativeEnvironment, resolveBuddyProcessControl } from '../../platform/native/nativeHost'
import { createProxyEnvironment } from '../../platform/process/proxyEnvironment'
import { windowsProgramDataEnvironment } from '../../platform/process/windowsHostShellDirectories'
import { HostConnection } from '../../platform/service/HostConnection'
import { LocalServiceServer } from '../../platform/service/LocalServiceServer'
import { createPrivateStartupRecord, pruneCoreStartupRecords } from '../../platform/service/privateStartupRecord'
import { ServiceChildProcess } from '../../platform/service/ServiceChildProcess'
import { ServiceProfileOwner } from '../../platform/service/ServiceProfileOwner'
import { ServiceRpcChannel } from '../../platform/service/ServiceRpcChannel'
import { startupFailure } from '../../platform/service/serviceStartupFailure'
import { measureServiceStartupStep } from '../../platform/service/serviceStartupStep'
import { writePlatformHostDiagnostic } from '../../platform/service/writePlatformHostDiagnostic'
import { validateWindowsFilePath } from '../../platform/windows/filePath'
import { APPLICATION_DIAGNOSTIC_METHOD, safeDiagnosticReporter } from '../../shared/diagnostics/applicationDiagnostic'
import { ApplicationEvents } from '../../shared/observability/ApplicationEvents'
import { isWindows } from '../../shared/platform/identifiers'
import { desktopOpenIntentSchema, platformHostReadySchema, serviceIdentitySchema, serviceMaintenanceTicketSchema, serviceStopReasonSchema } from '../../shared/service/localServiceProtocol'
import { RuntimeRollbackError } from './RuntimeRollbackError'
import { writeServiceStderr } from './writeServiceStderr'

type Runtime = Awaited<ReturnType<typeof startServiceRuntime>>
interface ServiceMaintenance {
  token: string
  hostId: string
  kind: 'backup' | 'restart'
  phase: 'stopping' | 'stopped' | 'resuming' | 'failed'
  pending?: Promise<unknown>
}

interface HostGeneration {
  id: string
  server: LocalServiceServer
  child: ServiceChildProcess
  peer?: ServiceRpcChannel
  intentional: boolean
  cancelReady: () => void
}

export class CancelledServiceStartup extends Error {
  constructor() { super('SERVICE_STOPPING') }
}

export async function startLocalServiceDaemon(config: ServiceLaunch, options: { restartDesktop?: () => void, foreground?: boolean, signal?: AbortSignal, parentOperationId?: string, startupSteps?: readonly ApplicationDiagnostic[] } = {}) {
  const nativePaths = { serviceResourcesRoot: config.resourcesRoot }
  const processControl = resolveBuddyProcessControl(nativePaths)
  const owner = await ServiceProfileOwner.acquire(config, processControl)
  const recordStartup = createPrivateStartupRecord(join(config.profileRoot, '.runtime'), 'core', config.buildId)
  let hostBoundary: 'core_management' | 'host_spawn' | 'host_bootstrap' | 'host_handshake' | 'runtime' = 'core_management'
  let initialHostPid: number | undefined
  let firstFailure: StartupFailure | undefined
  let hostOutcome: 'pending' | 'ready' | 'failed' | 'cancelled' | 'timeout' = 'pending'
  let cleanup: NonNullable<Parameters<typeof recordStartup>[2]>['cleanup']
  let stopStarted: number
  let hostVerifiedBy: 'process_group' | 'exit_and_guard' | undefined
  const identity = serviceIdentitySchema.parse(serviceIdentitySchema.strip().parse(owner.discovery))
  const host = new HostConnection()
  const events = new ApplicationEvents()
  const parent = options.parentOperationId ?? randomUUID()
  const loadModules = () => measureServiceStartupStep('runtime.module_load', parent, () => import('./localServiceRuntime'))
  const localChecks = new AbortController()
  const checkResources = () => measureServiceStartupStep('runtime.node_resources', parent, async () => {
    const { inspectNodeServiceResources } = await import('./platform/nodeServiceConfig')
    return inspectNodeServiceResources({ profile: config.profile, buddyHome: join(config.profileRoot, 'buddy'), resourcesRoot: config.resourcesRoot }, localChecks.signal)
  })
  let resources: ReturnType<typeof checkResources>
  const cancelStartup = Promise.withResolvers<never>()
  void cancelStartup.promise.catch(() => {})
  let modules: ReturnType<typeof loadModules>
  let runtime: Runtime | undefined
  let generation: HostGeneration | undefined
  let startup: Promise<void>
  let foreground: Promise<unknown> | undefined
  let stopping: Promise<void> | undefined
  let recovering: Promise<void> | undefined
  let failures = 0
  let restartRequested = false
  let exitingHost: string | undefined
  let runtimeGeneration = randomUUID()
  let readyHost: z.infer<typeof platformHostReadySchema> | undefined
  let builtinSkillsDirectories: readonly string[] = []
  let maintenance: ServiceMaintenance | undefined
  const attachedClients = new Set<ServiceRpcChannel>()
  const platformReady = Promise.withResolvers<void>()
  const desktopRequests = new AbortController()
  void platformReady.promise.catch(() => {})
  function recordStartupFailure(error: unknown) {
    if (hostOutcome === 'ready')
      hostBoundary = 'runtime'
    firstFailure ??= startupFailure(error instanceof RuntimeRollbackError ? error.cause : error)
    hostEvidence(hostOutcome === 'timeout' ? 'timeout' : 'failed')
  }
  function hostEvidence(outcome = hostOutcome) {
    hostOutcome = outcome
    void recordStartup(hostBoundary, outcome, {
      hostPid: initialHostPid,
      hostLaunchId: readyHost?.launchId,
      serviceInstanceId: identity.serviceInstanceId,
      parentOperationId: parent,
      cleanup: cleanup && { ...cleanup, durationMs: Math.round(performance.now() - stopStarted), hostVerifiedBy },
    }, firstFailure)
  }
  function publishRuntime(status: z.infer<typeof serviceRuntimeStateSchema>['status'], errorCode: string | null = null) {
    if (host.available)
      host.notify('service.runtimeState', { generation: runtimeGeneration, status, maintenance: maintenance?.kind === 'backup' ? 'backup' : null, errorCode })
  }
  function assertCurrentHost(ready: z.infer<typeof platformHostReadySchema>) {
    if (stopping)
      throw new Error('SERVICE_STOPPING')
    if (generation?.intentional || host.instanceId !== ready.hostInstanceId)
      throw new Error('PLATFORM_HOST_UNAVAILABLE')
  }
  function bindReadyHost(ready: z.infer<typeof platformHostReadySchema>) {
    assertCurrentHost(ready)
    if (currentPlatform.shell === 'powershell') {
      process.env.PI_POWERSHELL_PATH = hostPowerShell(ready.windowsPowerShell)
    }
    readyHost = ready
    updateProxy(ready.proxy.httpProxy)
  }
  async function createRuntime() {
    const { value: { startServiceRuntime, createRpcRuntimePlatform } } = await modules
    assertCurrentHost(readyHost!)
    const value = await startServiceRuntime({ buddyHome: join(config.profileRoot, 'buddy'), builtinSkillsDirectories, proxy: readyHost!.proxy, platform: createRpcRuntimePlatform(host), events, serviceInstanceId: runtimeGeneration, storageAuthority: config.storageAuthority, forceEventRecovery: process.env.LEXORA_BUDDY_EVENT_RECOVERY === 'full', notify: (method, params) => {
      if (host.available)
        host.notify(method, params)
    }, onFatalFailure: (error) => {
      terminate(error)
    } })
    runtime = value
    if (stopping)
      throw new Error('SERVICE_STOPPING')
    value.startMaintenance()
    return value
  }
  let stopAdmission: Promise<void> | undefined
  let stopFailed = false
  let executionStopped = false
  async function requestStop(raw: unknown, fromHost = false) {
    const input = z.object({ expectedServiceInstanceId: z.literal(identity.serviceInstanceId), reason: serviceStopReasonSchema, commandId: z.uuid() }).strict().parse(raw)
    if (stopFailed)
      throw Object.assign(new Error('SERVICE_REQUIRES_RECOVERY'), { code: 'SERVICE_REQUIRES_RECOVERY' })
    // The management acknowledgement is not a second durable command receipt.
    // Join the first admission even in the gap before setImmediate starts drain.
    restartRequested = false
    if (!stopping) {
      stopAdmission ??= admitStop(input.commandId).catch((error) => {
        stopAdmission = undefined
        throw error
      })
      await stopAdmission
    }
    if (fromHost && generation)
      exitingHost = generation.id
    return fromHost && executionStopped ? { accepted: true, executionStopped: true } : { accepted: true }
  }
  async function admitStop(commandId: string) {
    if (runtime?.commands && !maintenance) {
      const commands = runtime.commands
      const result = await commands.control.execute('runtime.stop', { dataGeneration: commands.identity.dataGeneration, expectedServiceInstanceId: commands.identity.serviceInstanceId, commandId, intent: { targetServiceInstanceId: commands.identity.serviceInstanceId, scope: 'stop_service' } })
      if (result.receipt.decision !== 'accepted')
        throw new Error('SERVICE_STOP_REJECTED')
      await commands.control.waitForEffects()
    }
    if (generation)
      generation.intentional = true
    desktopRequests.abort()
    setImmediate(() => {
      void beginStop().catch(reportFailure)
    })
  }
  host.onRequest('service.exitDesktop', raw => requestStop(raw, true))
  host.onRequest('service.restartDesktop', async (raw) => {
    z.object({ expectedServiceInstanceId: z.literal(identity.serviceInstanceId) }).strict().parse(raw)
    if (!options.restartDesktop || stopAdmission || stopping || recovering || maintenance || owner.discovery.phase !== 'ready')
      throw new Error('SERVICE_NOT_READY')
    if (!restartRequested) {
      restartRequested = true
      setImmediate(() => options.restartDesktop!())
    }
    return { accepted: true }
  })
  host.onRequest('service.beginMaintenance', async (raw) => {
    const input = z.object({ expectedServiceInstanceId: z.literal(identity.serviceInstanceId), kind: z.enum(['backup', 'restart']) }).strict().parse(raw)
    if (stopAdmission || restartRequested || stopping || recovering || maintenance || !runtime || owner.discovery.phase !== 'ready' || !host.instanceId)
      throw new Error('SERVICE_NOT_READY')
    if (input.kind === 'backup' && !runtime.prepareIdleShutdown())
      throw new Error('SNAPSHOT_RUNTIME_BUSY')
    const ticket: ServiceMaintenance = { token: randomUUID(), hostId: host.instanceId, kind: input.kind, phase: 'stopping' }
    maintenance = ticket
    const previous = runtime
    publishRuntime('stopping')
    for (const peer of attachedClients) peer.close(new Error('SERVICE_MAINTENANCE'))
    ticket.pending = (async () => {
      await owner.publish('maintenance')
      await previous.dispose()
      runtime = undefined
      ticket.phase = 'stopped'
      publishRuntime('stopped')
    })().catch((error) => {
      ticket.phase = 'failed'
      publishRuntime('offline', 'SERVICE_MAINTENANCE_FAILED')
      throw error
    })
    await ticket.pending
    return { token: ticket.token, generation: runtimeGeneration }
  })
  host.onRequest('service.endMaintenance', async (raw) => {
    const input = serviceMaintenanceTicketSchema.parse(raw)
    const ticket = maintenance
    if (!ticket || ticket.token !== input.token || runtimeGeneration !== input.generation || host.instanceId !== ticket.hostId || ticket.phase !== 'stopped' || stopping)
      throw new Error('SERVICE_MAINTENANCE_CHANGED')
    ticket.phase = 'resuming'
    runtimeGeneration = randomUUID()
    publishRuntime('starting')
    ticket.pending = (async () => {
      await createRuntime()
      if (stopping || host.instanceId !== ticket.hostId)
        throw new Error('SERVICE_MAINTENANCE_CHANGED')
      maintenance = undefined
      await owner.publish('ready')
      publishRuntime('ready')
    })().catch((error) => {
      maintenance = ticket
      ticket.phase = 'failed'
      publishRuntime('offline', 'SERVICE_MAINTENANCE_FAILED')
      throw error
    })
    await ticket.pending
    return { generation: runtimeGeneration }
  })
  let resolveRuntime!: (runtime: Runtime) => void
  let rejectRuntime!: (error: unknown) => void
  const available = new Promise<Runtime>((resolve, reject) => {
    resolveRuntime = resolve

    rejectRuntime = reject
  })
  void available.catch(() => {})
  async function openDesktop(intent: DesktopOpenIntent, signal?: AbortSignal) {
    const allowStarting = intent.kind === 'tasks' && !intent.conversationId
    const requestSignal = signal ? AbortSignal.any([signal, desktopRequests.signal]) : desktopRequests.signal
    const deadline = performance.now() + (allowStarting ? 145_000 : 25_000)
    const remaining = () => {
      requestSignal.throwIfAborted()
      const ms = Math.ceil(deadline - performance.now())
      if (ms <= 0)
        throw new RuntimeRequestTimeoutError('host.openDesktop')
      return ms
    }
    const waitForHost = async (pending: Promise<void>) => {
      const ms = remaining()
      const cancelled = Promise.withResolvers<never>()
      const abort = () => cancelled.reject(requestSignal.reason)
      const timer = setTimeout(() => cancelled.reject(new RuntimeRequestTimeoutError('host.openDesktop')), ms)
      requestSignal.addEventListener('abort', abort, { once: true })
      try {
        await Promise.race([pending, cancelled.promise])
      }
      finally {
        clearTimeout(timer)
        requestSignal.removeEventListener('abort', abort)
      }
    }
    try {
      if (owner.discovery.phase === 'starting' && allowStarting)
        await waitForHost(platformReady.promise)
      const target = allowStarting ? { kind: 'tasks', foregroundLaunch: true } : intent
      let lostHost: HostGeneration | undefined
      for (;;) {
        if (allowStarting && recovering)
          await waitForHost(recovering)
        requestSignal.throwIfAborted()
        const phase = owner.discovery.phase
        const current = generation
        if (stopping || !current?.peer || current.intentional || current === lostHost || (phase !== 'ready' && !(allowStarting && phase === 'starting')))
          throw new Error('SERVICE_NOT_READY')
        const hostLaunchId = readyHost?.launchId
        try {
          const reply = await current.peer.request('host.openDesktop', target, remaining(), requestSignal)
          if (reply && typeof reply === 'object' && hostLaunchId)
            return { ...reply, hostLaunchId }
          return reply
        }
        catch (error) {
          // Only a lost Host can invalidate a pending default-window request.
          // Never replay a target action, timeout, explicit reply or cancellation.
          if (!allowStarting || lostHost || !current.peer.closed || !recovering || requestSignal.aborted
            || error instanceof RuntimeRemoteError || error instanceof RuntimeRequestTimeoutError) {
            throw error
          }
          lostHost = current
        }
      }
    }
    catch (error) {
      if (desktopRequests.signal.aborted || firstFailure) {
        const reason = firstFailure ? 'startup_failed' : 'cancelled'
        return { accepted: false, uiReady: false, targetVisible: false, visible: false, focused: false, reason, failure: firstFailure, hostLaunchId: readyHost?.launchId }
      }
      throw error
    }
  }
  const management = new LocalServiceServer({
    endpoint: endpoint(owner.discovery.managementEndpoint),
    identity,
    role: 'management',
    secret: owner.managementSecret,
    connected(frames) {
      const peer = new ServiceRpcChannel(frames)
      peer.onRequest('service.status', (raw) => {
        z.object({}).strict().parse(raw)
        return owner.discovery
      })
      let attached = false
      peer.onRequest('service.attachDesktop', async (raw, signal) => {
        if (attached)
          throw new Error('SERVICE_CLIENT_ALREADY_ATTACHED')
        attached = true
        z.object({ expectedServiceInstanceId: z.literal(identity.serviceInstanceId) }).strict().parse(raw)
        if (stopping || recovering || maintenance)
          throw new Error('SERVICE_NOT_READY')
        const service = runtime ?? await available
        signal?.throwIfAborted()
        if (stopping || peer.closed || service !== runtime || maintenance)
          throw new Error('SERVICE_NOT_READY')
        attachedClients.add(peer)
        peer.onDidClose((rpcDisconnect) => {
          attachedClients.delete(peer)
          if (!stopping && !maintenance && !recovering && !generation?.intentional)
            events.publish({ event: 'management.connection_closed', component: 'runtime.management', level: 'warn', generation: runtimeGeneration, rpcDisconnect })
        })
        service.connectClient('product', peer)
        service.connectClient('management', peer)
        return { serviceInstanceId: identity.serviceInstanceId, pid: process.pid, generation: runtimeGeneration }
      })
      peer.onRequest('service.openDesktop', async (raw, signal) => {
        const input = z.object({ expectedServiceInstanceId: z.literal(identity.serviceInstanceId), intent: desktopOpenIntentSchema }).strict().parse(raw)
        return openDesktop(input.intent, signal)
      })
      if (isWindows(currentPlatform.id)) {
        peer.onRequest('service.quitForInstall', async (raw) => {
          z.object({ expectedServiceInstanceId: z.literal(identity.serviceInstanceId) }).strict().parse(raw)
          if (!host.available || stopping || recovering || maintenance || restartRequested || owner.discovery.phase !== 'ready')
            throw new Error('SERVICE_NOT_READY')
          // The Host must save drafts and admit the shutdown before it calls service.exitDesktop.
          return host.request('host.quitForInstall', {}, 5000)
        })
      }
      peer.onRequest('service.stop', async (raw) => {
        return requestStop(raw)
      })
    },
  })
  const product = new LocalServiceServer({
    endpoint: endpoint(owner.discovery.productEndpoint),
    identity,
    role: 'product',
    secret: owner.productSecret,
    connected(frames, connectionId) {
      if (!runtime || stopping || owner.discovery.phase !== 'ready')
        throw new Error('SERVICE_NOT_READY')
      const connection = runtime.createLocalProductConnection({ connectionId, send: frame => frames.send(frame), close: () => frames.close(), assertCurrent: () => {
        if (stopping)
          throw new Error('SERVICE_STOPPING')
      } })
      frames.onFrame((frame) => {
        void connection.receive(frame)
      })
      frames.onDidClose(() => connection.close())
    },
  })
  function endpoint(address: string) {
    return localTransports[currentPlatform.transport](address, { ownsProfileLease: () => true })
  }
  function reportFailure(error: unknown) {
    writeServiceStderr(`Lexora service unavailable: ${error instanceof Error && /^[A-Z_]+$/.test(error.message) ? error.message : 'SERVICE_FAILED'}\n`)
  }
  function terminate(error: unknown) {
    recordStartupFailure(error)
    reportFailure(error)
    void beginStop().then(() => {
      process.exitCode = 1
    }).catch(reportFailure)
  }
  async function launchHost(afterBootstrap?: () => Promise<unknown>) {
    if (stopping)
      throw new Error('SERVICE_STOPPING')
    const id = randomUUID()
    const secret = randomBytes(32).toString('hex')
    const address = process.platform === 'win32' ? `\\\\.\\pipe\\lexora-${id}-host` : join(dirname(owner.discovery.managementEndpoint), `${id.slice(0, 8)}-host.sock`)
    let accept!: (value: z.infer<typeof platformHostReadySchema>) => void
    let reject!: (reason: unknown) => void
    const ready = new Promise<z.infer<typeof platformHostReadySchema>>((resolve, fail) => {
      accept = resolve

      reject = fail
    })
    void ready.catch(() => {})
    const timeout = setTimeout(() => reject(new Error('PLATFORM_HOST_READINESS_TIMEOUT')), 120000)
    let current: HostGeneration | undefined
    const server = new LocalServiceServer({ endpoint: endpoint(address), identity, role: 'host', secret, singleUse: true, connected(frames) {
      if (stopping || !current || current !== generation || current.intentional)
        throw new Error('PLATFORM_HOST_CHANGED')
      const peer = new ServiceRpcChannel(frames)
      current.peer = peer
      host.attach(id, peer)
      peer.onRequest('host.ready', (raw) => {
        const input = platformHostReadySchema.parse(raw)
        if (input.hostInstanceId !== id)
          throw new Error('PLATFORM_HOST_CHANGED')
        accept(input)
        return { accepted: true }
      })
      const connected = current
      peer.onDidClose((rpcDisconnect) => {
        if (!connected.intentional && connected === generation && !stopping) {
          writePlatformHostDiagnostic({
            event: 'platform_host.connection_closed',
            level: 'warn',
            component: 'runtime.platform_host',
            generation: connected.id,
            hostPid: connected.child.child.pid,
            rpcDisconnect,
          })
        }
        host.detach(id)
        reject(new Error('PLATFORM_HOST_UNAVAILABLE'))
        lost(connected)
      })
    } })
    try {
      await server.listen()
      if (stopping)
        throw new Error('SERVICE_STOPPING')
      const child = new ServiceChildProcess({ executable: config.hostExecutable, args: [...config.hostArguments, '--lexora-platform-host'], processControl, runtimeGuard: createBuddyNativeEnvironment(nativePaths).LEXORA_BUDDY_RUNTIME_GUARD, env: { ...process.env, ...windowsProgramDataEnvironment(), ...createBuddyNativeEnvironment(nativePaths), LEXORA_HOME: config.defaultRoot ?? config.profileRoot, LEXORA_BUDDY_PROFILE: config.profile, LEXORA_BUDDY_STORAGE_AUTHORITY: config.storageAuthority }, output: (_stream, value) => writeServiceStderr(value) })
      const launched = { id, server, child, intentional: false, cancelReady: () => reject(new Error('SERVICE_STOPPING')) }
      current = launched
      generation = launched
      if (afterBootstrap) {
        initialHostPid = child.child.pid
        hostBoundary = 'host_bootstrap'
        hostEvidence('pending')
      }
      void child.exited.then((exit) => {
        writePlatformHostDiagnostic({
          event: 'platform_host.process_exited',
          level: launched.intentional || stopping ? 'info' : 'warn',
          component: 'runtime.platform_host',
          generation: id,
          hostPid: child.child.pid,
          exit,
        })
        reject(new Error('PLATFORM_HOST_EXITED'))

        lost(launched)
      }, reject)
      await child.ready({ version: 1, identity, profile: config.profile, profileRoot: config.profileRoot, resourcesRoot: config.resourcesRoot, endpoint: address, managementEndpoint: owner.discovery.managementEndpoint, managementSecret: owner.managementSecret, hostInstanceId: id, secret })
      if (stopping)
        throw new Error('SERVICE_STOPPING')
      if (launched.intentional)
        throw new Error('PLATFORM_HOST_UNAVAILABLE')
      if (afterBootstrap) {
        hostBoundary = 'host_handshake'
        hostEvidence('pending')
        void afterBootstrap().catch(reject)
      }
      const input = await ready
      bindReadyHost(input)
      return input
    }
    catch (error) {
      if (afterBootstrap) {
        if (!stopping)
          firstFailure ??= startupFailure(error)
        hostEvidence(stopping ? 'cancelled' : error instanceof Error && error.message === 'PLATFORM_HOST_READINESS_TIMEOUT' ? 'timeout' : 'failed')
      }
      if (current) {
        current.intentional = true
        host.detach(id)
        await current.child.stopAndVerify()
      }
      await server.dispose()
      if (generation === current)
        generation = undefined
      throw error
    }
    finally {
      clearTimeout(timeout)
    }
  }
  function lost(current: HostGeneration) {
    if (current.intentional || current !== generation || stopping)
      return
    current.intentional = true
    host.detach(current.id)
    if (recovering)
      return
    if (maintenance) {
      maintenance.phase = 'failed'
      terminate(new Error('PLATFORM_HOST_UNAVAILABLE'))
      return
    }
    if (!runtime) {
      localChecks.abort(new Error('PLATFORM_HOST_UNAVAILABLE'))
      return
    }
    recovering = Promise.resolve().then(async () => {
      await owner.publish('recovering')
      updateProxy('http://127.0.0.1:0')
      const suspended = runtime!.suspendPlatform('PLATFORM_HOST_UNAVAILABLE')
      void suspended.catch(() => {})
      await current.child.stopAndVerify()
      await current.server.dispose()
      generation = undefined
      await suspended
      while (failures < 3) {
        if (stopping)
          return
        failures++
        let ready: z.infer<typeof platformHostReadySchema>
        try {
          ready = await launchHost()
        }
        catch (error) {
          if (generation)
            throw error
          continue
        }
        if (stopping)
          return
        assertCurrentHost(ready)
        await runtime!.resumePlatform(ready.proxy)
        if (host.instanceId !== ready.hostInstanceId)
          throw new Error('PLATFORM_HOST_UNAVAILABLE')
        if (stopping)
          return
        await owner.publish('ready')
        if (host.instanceId !== ready.hostInstanceId)
          throw new Error('PLATFORM_HOST_UNAVAILABLE')
        publishRuntime('ready')
        writePlatformHostDiagnostic({ event: 'platform_host.recovered', level: 'info', component: 'runtime.platform_host', generation: ready.hostInstanceId, previousGeneration: current.id, attempt: failures })
        return
      }
      if (!stopping)
        throw new Error('PLATFORM_HOST_RECOVERY_EXHAUSTED')
    }).catch(terminate).finally(() => {
      recovering = undefined
    })
  }
  function beginStop(): Promise<void> {
    return stopping ??= Promise.resolve().then(drain).catch(async (error: unknown) => {
      stopFailed = true
      if (cleanup?.outcome !== 'failed')
        cleanup = { outcome: 'failed', code: 'SERVICE_STOP_UNCONFIRMED' }
      hostEvidence()
      await owner.publish('failed').catch(() => {})
      throw error
    })
  }
  async function stop(): Promise<void> {
    // Bound the caller, not the cleanup. Late confirmations must still reach
    // owner.dispose(); a second caller joins the original drain, never a retry.
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([beginStop(), new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('SERVICE_STOP_UNCONFIRMED')), 45_000)
      })])
    }
    finally { clearTimeout(timer) }
  }
  async function drain(): Promise<void> {
    stopStarted = performance.now()
    const errors: unknown[] = []
    const report = safeDiagnosticReporter((event) => {
      writePlatformHostDiagnostic(event)
      if (host.available)
        host.notify(APPLICATION_DIAGNOSTIC_METHOD, event)
    })
    const phase = async (name: string, operation: () => Promise<unknown>, milliseconds: number) => {
      const component = `runtime.stop.${name}`
      const timer = setTimeout(() => {
        report({ event: 'service.stop_slow', component, level: 'warn', durationMs: milliseconds })
        if (!errors.length) {
          cleanup = { outcome: 'pending', component: name }
          hostEvidence()
        }
      }, milliseconds)
      try {
        await operation()
      }
      catch (error) {
        errors.push(error)
        const errorCode = error instanceof Error && /^SERVICE_[A-Z_]{1,88}$/.test(error.message) ? error.message : 'SERVICE_STOP_UNCONFIRMED'
        if (errors.length === 1)
          cleanup = { outcome: 'failed', component: name, code: errorCode }
        report({ event: 'service.stop_failed', component, errorCode, level: 'error' })
      }
      finally { clearTimeout(timer) }
    }
    desktopRequests.abort()
    localChecks.abort(new Error('SERVICE_STOPPING'))
    cancelStartup.reject(new Error('SERVICE_STOPPING'))
    generation?.cancelReady()
    await phase('startup', async () => {
      const [result] = await Promise.allSettled([startup, resources, stopAdmission])
      // A rejected start normally owns no Runtime. Failed rollback is different:
      // there is no handle for runtime?.dispose() to verify a second time.
      if (result.status === 'rejected' && result.reason instanceof RuntimeRollbackError)
        throw result.reason
    }, 20_000)
    try {
      await owner.publish('stopping')
    }
    catch {
      // A full or unwritable volume must not prevent the actual shutdown.
      // Admission is already closed in memory and the lease is still held.
      report({ event: 'service.stop_notification_failed', component: 'runtime.stop.discovery', level: 'warn' })
    }
    await phase('product', () => product.dispose(), 2_000)
    await phase('recovery', async () => recovering, 15_000)
    await phase('maintenance', async () => maintenance?.pending, 30_000)
    await phase('runtime', async () => runtime?.dispose(), 20_000)
    executionStopped = !errors.length
    if (executionStopped && host.available) {
      try {
        host.notify('service.executionStopped', {})
      }
      catch {
        report({ event: 'service.stop_notification_failed', component: 'runtime.stop.host', level: 'warn' })
      }
    }
    if (generation) {
      generation.intentional = true
      const current = generation
      const fromHost = exitingHost === current.id
      const peer = current.peer
      if (!fromHost && peer && !peer.closed) {
        try {
          await peer.request('host.stop', {}, 10_000)
        }
        catch (error) {
          // A lost acknowledgement is not a negative cleanup receipt. Still
          // fail closed on an explicit failure returned by the desktop.
          if (error instanceof RuntimeRequestTimeoutError || (peer.closed && !(error instanceof RuntimeRemoteError))) {
            report({ event: 'service.stop_notification_failed', component: 'runtime.stop.host', level: 'warn' })
          }
          else {
            report({ event: 'service.stop_failed', component: 'runtime.stop.host', level: 'error' })
            if (!errors.length)
              cleanup = { outcome: 'failed', component: 'host', code: 'SERVICE_STOP_UNCONFIRMED' }
            errors.push(error)
          }
        }
      }
      // Graceful exit is best effort; only stopAndVerify proves group/Job cleanup.
      if (fromHost || isWindows(currentPlatform.id)) {
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          await Promise.race([current.child.exited, new Promise<void>((resolve) => {
            timer = setTimeout(resolve, fromHost ? 20_000 : 11_000)
          })])
        }
        catch (error) { errors.push(error) }
        finally { clearTimeout(timer) }
      }
      await phase('host_cleanup', async () => {
        await current.child.stopAndVerify()
        hostVerifiedBy = isWindows(currentPlatform.id) ? 'exit_and_guard' : 'process_group'
      }, 12_000)
      host.detach(current.id)
      await phase('host_listener', () => current.server.dispose(), 2_000)
    }
    host.close(new Error('SERVICE_STOPPED'))
    // After verified Host cleanup let a failed bootstrap process exit naturally.
    // SQLite retains the profile lease until process exit, never a manual release.
    if (errors.length === 1 && errors[0] instanceof RuntimeRollbackError)
      management.unref()
    if (errors.length)
      throw new AggregateError(errors, 'SERVICE_STOP_UNCONFIRMED')
    await management.dispose()
    cleanup = { outcome: 'verified' }
    hostEvidence()
    await owner.dispose()
    writePlatformHostDiagnostic({ event: 'service.lease_released', component: 'runtime.stop', level: 'info', parentOperationId: parent, durationMs: Math.round(performance.now() - stopStarted) })
  }
  startup = (async () => {
    hostEvidence('pending')
    try {
      await management.listen()
      await owner.publish('starting')
      pruneCoreStartupRecords(join(config.profileRoot, '.runtime'), identity.serviceInstanceId, localChecks.signal)
    }
    catch (error) {
      hostEvidence(stopping ? 'cancelled' : 'failed')
      throw error
    }
    hostBoundary = 'host_spawn'
    hostEvidence('pending')
    const { value: ready, record: handshake } = await measureServiceStartupStep('runtime.host_handshake', parent, () => launchHost(() => {
      resources = checkResources()
      modules = loadModules()
      return Promise.all([resources, modules])
    }))
    hostEvidence('ready')
    const reportStartup = safeDiagnosticReporter(event => host.notify(APPLICATION_DIAGNOSTIC_METHOD, event))
    options.startupSteps?.forEach(reportStartup)
    reportStartup(handshake)
    assertCurrentHost(ready)
    publishRuntime('starting')
    platformReady.resolve()
    if (options.foreground)
      foreground = openDesktop({ kind: 'tasks' })
    // A renderer may fail before runtime admission completes. Observe the
    // rejection now, but keep it for the supervisor rather than inventing a reply.
    void foreground?.catch(() => {})
    const { record: admission } = await measureServiceStartupStep('runtime.product_ready', parent, async () => {
      const [local, loaded] = await Promise.race([Promise.all([resources, modules]), cancelStartup.promise])
      reportStartup(local.record)
      reportStartup(loaded.record)
      assertCurrentHost(ready)
      const environment = await measureServiceStartupStep('runtime.node_environment', parent, () => loaded.value.activateNodeService(local.value))
      builtinSkillsDirectories = environment.value
      reportStartup(environment.record)
      if (stopping)
        throw new Error('SERVICE_STOPPING')
      await createRuntime()
      if (host.instanceId !== ready.hostInstanceId)
        throw new Error('PLATFORM_HOST_UNAVAILABLE')
      if (stopping)
        throw new Error('SERVICE_STOPPING')
      resolveRuntime(runtime!)
      await product.listen()
      if (stopping)
        throw new Error('SERVICE_STOPPING')
      await owner.publish('ready')
    })
    reportStartup(admission)
    if (!stopping)
      publishRuntime('ready')
  })()
  const onAbort = () => {
    void beginStop().catch(reportFailure)
  }
  options.signal?.addEventListener('abort', onAbort, { once: true })
  if (options.signal?.aborted)
    onAbort()
  try {
    await startup
    return {
      config,
      discovery: owner.discovery,
      stop,
      foreground,
      reopen: () => openDesktop({ kind: 'tasks' }),
      async stopForRestart() {
        await beginStop()
        return restartRequested
      },
    }
  }
  catch (error) {
    const cancelled = !!stopping && !firstFailure && error instanceof Error && error.message === 'SERVICE_STOPPING'
    if (cancelled) {
      hostEvidence('cancelled')
    }
    else if (!stopping) {
      recordStartupFailure(error)
    }
    platformReady.reject(error)
    rejectRuntime(error)
    await stop()
    if (cancelled)
      throw new CancelledServiceStartup()
    throw error
  }
  finally {
    options.signal?.removeEventListener('abort', onAbort)
  }
}

function hostPowerShell(path: string | undefined): string {
  try {
    const executable = validateWindowsFilePath(path ?? '')
    if (['pwsh.exe', 'powershell.exe'].includes(win32.basename(executable).toLowerCase()))
      return executable
  }
  catch {}
  throw new Error('PLATFORM_HOST_SHELL_INVALID')
}

function updateProxy(url: string): void {
  for (const key of Object.keys(process.env)) {
    if (/^(?:https?|all|no)_proxy$/i.test(key))
      delete process.env[key]
  }
  Object.assign(process.env, createProxyEnvironment(url), { NODE_USE_ENV_PROXY: '1' })
}
