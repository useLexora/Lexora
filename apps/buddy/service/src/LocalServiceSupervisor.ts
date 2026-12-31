import type { ApplicationDiagnostic } from '../../shared/diagnostics/applicationDiagnostic'
import type { ServiceLaunch } from '../../shared/service/localServiceProtocol'
import { randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { setImmediate } from 'node:timers/promises'
import { createBuddyNativeEnvironment, resolveBuddyProcessControl } from '../../platform/native/nativeHost'
import { ServiceChildProcess } from '../../platform/service/ServiceChildProcess'
import { readServiceLaunch, writePrivateServiceJson } from '../../platform/service/serviceFiles'
import { needsLauncherRecovery, readLauncherOpenResult, RESTART_RECOVERY_ARGUMENT, RESTART_RETRY_EXIT, startupFailure } from '../../platform/service/serviceStartupFailure'
import { measureServiceStartupStep } from '../../platform/service/serviceStartupStep'
import { assertStorageIdentity, storageBootstrapRoot, StorageLocationStore } from '../../platform/storage/StorageLocationStore'
import { CancelledServiceStartup, startLocalServiceDaemon } from './LocalServiceDaemon'
import { validateServiceRelease } from './validateServiceRelease'

export function startLocalServiceSupervisor(path: string, initial: { config: ServiceLaunch, validation: ApplicationDiagnostic, parent: string }) {
  let active: Awaited<ReturnType<typeof startLocalServiceDaemon>> | undefined
  let transition: Promise<void> | undefined
  let maintenance: ServiceChildProcess | undefined
  const shutdown = new AbortController()
  let stopping = false
  async function boot(openDesktop: boolean, parentOperationId: string, cold?: typeof initial) {
    const { launcherVerification, ...config } = cold?.config ?? await readServiceLaunch(path)
    const validation = cold?.validation ?? (await measureServiceStartupStep('runtime.process_installation_gate', parentOperationId, () => validateServiceRelease(config), releaseCheck => ({ releaseCheck }))).record
    if (stopping)
      return
    const defaultRoot = config.defaultRoot ?? config.profileRoot
    const store = new StorageLocationStore(join(storageBootstrapRoot(defaultRoot), 'location.json'), defaultRoot)
    if ((await store.read()).pending)
      await migrate(config, defaultRoot)
    if (stopping)
      return
    const state = await store.read()
    if (state.pending)
      throw new Error('SERVICE_STORAGE_MAINTENANCE_PENDING')
    await assertStorageIdentity(state)
    const profileRoot = await realpath(state.activeRoot)
    const activeConfig = { ...config, profileRoot, defaultRoot }
    await writePrivateServiceJson(path, activeConfig)
    const startupSteps = [validation]
    if (cold && launcherVerification)
      startupSteps.unshift(launcherVerification)
    try {
      active = await startLocalServiceDaemon(activeConfig, { tryRestartDesktop, foreground: openDesktop, startupSteps, parentOperationId, signal: shutdown.signal })
    }
    catch (error) {
      if (error instanceof CancelledServiceStartup)
        return
      throw error
    }
    if (stopping)
      await active.stop()
  }
  async function migrate(config: ServiceLaunch, defaultRoot: string) {
    const code = await runUtility(config, defaultRoot, '--lexora-storage-maintenance', {})
    if (!stopping && code !== 0)
      throw new Error('SERVICE_STORAGE_MAINTENANCE_FAILED')
  }
  async function runUtility(config: ServiceLaunch, defaultRoot: string, argument: string, input: unknown) {
    const native = { serviceResourcesRoot: config.resourcesRoot }
    const environment = createBuddyNativeEnvironment(native)
    const child = new ServiceChildProcess({ executable: config.hostExecutable, args: [...config.hostArguments, argument], env: { ...process.env, ...environment, LEXORA_HOME: defaultRoot, LEXORA_BUDDY_PROFILE: config.profile, LEXORA_BUDDY_SERVICE_MODE: 'utility' }, processControl: resolveBuddyProcessControl(native), runtimeGuard: environment.LEXORA_BUDDY_RUNTIME_GUARD, output: (_stream, value) => process.stderr.write(value) })
    maintenance = child
    try {
      await child.ready(input)
      return (await child.exited).code
    }
    finally {
      try {
        await child.stopAndVerify()
      }
      finally {
        maintenance = undefined
      }
    }
  }
  async function restart() {
    let parentOperationId: string = initial.parent
    let retrying = false
    for (;;) {
      if (stopping)
        return
      let failure
      let hostLaunchId: string | undefined
      try {
        if (!retrying && active) {
          if (!await active.stopForRestart() || stopping)
            return
          active = undefined
        }
        const reopen = !!active
        if (!reopen) {
          parentOperationId = randomUUID()
          await boot(true, parentOperationId)
        }
        if (stopping || !active)
          return
        const { outcome, reply } = readLauncherOpenResult(await (reopen ? active.reopen() : active.foreground))
        if (!needsLauncherRecovery(outcome))
          return
        hostLaunchId = reply?.hostLaunchId
        failure = outcome === 'startup_failed' && reply?.failure ? reply.failure : { code: `DESKTOP_OPEN_${outcome.toUpperCase()}` }
      }
      catch (error) {
        failure = startupFailure(error, 'SERVICE_RESTART_FAILED')
      }
      if (stopping)
        return
      // An in-app restart has no foreground launcher left. Only on failure,
      // show the same isolated recovery page using the supervised utility path.
      const config = initial.config
      const retry = (!active || active.discovery.phase === 'ready') && failure.code !== 'SERVICE_STOP_UNCONFIRMED'
      const code = await runUtility(config, config.defaultRoot ?? config.profileRoot, RESTART_RECOVERY_ARGUMENT, {
        failure,
        parentOperationId,
        hostLaunchId,
        retry,
        buildId: config.buildId,
        serviceInstanceId: active?.discovery.serviceInstanceId,
      })
      if (!retry || code !== RESTART_RETRY_EXIT)
        return
      retrying = true
    }
  }
  function tryRestartDesktop() {
    if (!active || stopping || transition)
      return false
    // Reserve the transition now, but let the Host receive its reply before draining.
    transition = setImmediate().then(restart).catch((error: unknown) => {
      const code = error instanceof Error && /^[A-Z_]+$/.test(error.message) ? error.message : 'SERVICE_RESTART_FAILED'
      process.stderr.write(`${code}\n`)
      if (!active && code !== 'SERVICE_STORAGE_MAINTENANCE_PENDING')
        process.exitCode = 1
    }).finally(() => { transition = undefined })
    return true
  }
  const ready = boot(false, initial.parent, initial)
  return {
    ready,
    async stop() {
      stopping = true
      shutdown.abort()
      await maintenance?.stopAndVerify()
      // Abort an outstanding foreground open before joining its transition.
      await active?.stop()
      await Promise.allSettled([ready, transition])
    },
  }
}
