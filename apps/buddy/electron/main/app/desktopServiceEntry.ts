import type { LocalServiceLaunchOptions } from '../../../platform/service/launchLocalService'
import type { ServiceStartupFailure, ServiceStartupStage } from './desktopServiceFailure'
import type { LauncherRecovery } from './desktopServiceRecovery'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { app, clipboard, dialog, powerMonitor } from 'electron'
import originalFs from 'original-fs'
import { z } from 'zod'
import { ensurePrivateDirectoriesSync } from '../../../platform/filesystem/privateDirectories'
import { RuntimeRemoteError, RuntimeRequestTimeoutError } from '../../../platform/ipc/runtimeRpcPeer'
import { resolveBuddyPrivateDirectories } from '../../../platform/native/nativeHost'
import { prepareLocalServiceLauncher } from '../../../platform/service/launchLocalService'
import { createPrivateStartupRecord, readCoreStartupRecord } from '../../../platform/service/privateStartupRecord'
import { needsLauncherRecovery, readLauncherOpenResult, RESTART_RECOVERY_ARGUMENT, RESTART_RETRY_EXIT, restartRecoverySchema } from '../../../platform/service/serviceStartupFailure'
import { storageBootstrapRoot } from '../../../platform/storage/StorageLocationStore'
import { acquireStorageRootLease } from '../../../platform/storage/StorageRootLease'
import { translateDesktopNative } from '../desktopNativeI18n'
import { INSTALLER_EXIT_ARGUMENT, resolveDesktopLaunchIntent } from '../startupIntent'
import { prepareStorageBootstrap, readStorageBootstrap } from '../storage/storageBootstrap'
import { resolveDesktopRuntimePaths } from './desktopRuntimePaths'
import { readServiceStartupFailure, serviceStartupFailureText } from './desktopServiceFailure'

export async function startDesktopServiceEntry(allowReady?: () => void): Promise<boolean> {
  const platformHost = process.argv.includes('--lexora-platform-host')
  const maintenance = process.argv.includes('--lexora-storage-maintenance')
  if (!platformHost && !maintenance && process.env.LEXORA_BUDDY_SERVICE_MODE === 'utility' && process.argv.includes(RESTART_RECOVERY_ARGUMENT))
    return restartRecovery(allowReady)
  if (platformHost || maintenance || process.env.LEXORA_BUDDY_SERVICE_MODE === 'utility' || (!app.isPackaged && process.env.LEXORA_BUDDY_SERVICE_MODE !== 'daemon')) {
    if (process.platform === 'win32')
      app.setPath('sessionData', join(storageBootstrapRoot(resolveDesktopRuntimePaths().lexoraHome), 'migration-session'))
    return false
  }
  const installerExit = process.argv.includes(INSTALLER_EXIT_ARGUMENT)
  let foreground = !installerExit && resolveDesktopLaunchIntent(process.argv) === 'foreground'
  let evidence: ReturnType<typeof createPrivateStartupRecord> | undefined
  let stage: ServiceStartupStage = 'installation'
  const parentOperationId = randomUUID()
  const context: LauncherRecovery = { parentOperationId, retry: () => app.relaunch() }
  let pendingFailure: ServiceStartupFailure | undefined
  try {
    const paths = resolveDesktopRuntimePaths()
    const previousUserData = app.getPath('userData')
    const previousSessionData = app.getPath('sessionData')
    if (process.platform === 'win32')
      app.setPath('sessionData', join(storageBootstrapRoot(paths.lexoraHome), 'launcher'))
    const releaseSetPath = app.isPackaged ? join(process.resourcesPath, 'release-set.json') : join(app.getAppPath(), '.output/release-set.json')
    const launcher = await prepareLocalServiceLauncher(releaseSetPath, paths.lexoraHome, installerExit ? 'quit_for_install' : 'launch', originalFs, parentOperationId)
    context.buildId = launcher.buildId
    stage = 'storage'
    const storage = readStorageBootstrap(paths.lexoraHome)
    context.activeRoot = storage.state.activeRoot
    const launcherData = join(storage.bootstrapRoot, 'launcher')
    ensurePrivateDirectoriesSync([launcherData], resolveBuddyPrivateDirectories({ appPath: app.getAppPath(), resourcesPath: process.resourcesPath, isPackaged: app.isPackaged }))
    app.setName(paths.appName)
    app.setPath('userData', launcherData)
    app.setPath('sessionData', launcherData)
    const platformArguments = ['ozone-platform', 'password-store', 'user-data-dir', 'disable-gpu', 'disable-setuid-sandbox'].flatMap((name) => {
      if (!app.commandLine.hasSwitch(name))
        return []
      const value = app.commandLine.getSwitchValue(name)
      return [value ? `--${name}=${value}` : `--${name}`]
    })
    if (process.platform === 'darwin' && !installerExit)
      await app.whenReady()
    foreground = foreground && !(process.platform === 'darwin' && app.getLoginItemSettings().wasOpenedAtLogin)
    stage = 'connect'
    if (foreground && launcher.buildId) {
      evidence = createPrivateStartupRecord(launcherData, 'launcher', launcher.buildId)
      void evidence(stage, 'pending', { parentOperationId })
    }
    const options: LocalServiceLaunchOptions = {
      profileRoot: storage.state.activeRoot,
      defaultRoot: paths.lexoraHome,
      profile: paths.profile,
      hostExecutable: process.execPath,
      hostArguments: [...platformArguments, ...app.isPackaged ? [] : [app.getAppPath()]],
      leaseDirectory: join(paths.profile === 'test' ? dirname(paths.lexoraHome) : homedir(), '.lexora-locations', 'locks'),
      storageAuthority: 'sqlite',
      connectDuringStartup: foreground || installerExit,
    }
    let connection = await launcher.connect(options)
    if (!connection && launcher.start) {
      stage = 'storage'
      void evidence?.(stage, 'pending', { parentOperationId })
      const acquire = () => acquireStorageRootLease(storage.state.activeRoot, options.leaseDirectory, resolveBuddyPrivateDirectories({ appPath: app.getAppPath(), resourcesPath: process.resourcesPath, isPackaged: app.isPackaged }))
      let release: (() => void) | undefined
      try {
        release = acquire()
      }
      catch (error) {
        if (!(error instanceof Error) || !('code' in error) || error.code !== 'STORAGE_ROOT_IN_USE')
          throw error
        connection = await launcher.connect({ ...options, waitForDiscovery: true })
        if (!connection)
          release = acquire()
      }
      if (release) {
        let maintenance: boolean
        try {
          const prepared = prepareStorageBootstrap(paths, resolveBuddyPrivateDirectories({ appPath: app.getAppPath(), resourcesPath: process.resourcesPath, isPackaged: app.isPackaged }))
          const { requestPersistenceUpgrade } = await import('../storage/requestPersistenceUpgrade')
          await requestPersistenceUpgrade(prepared)
          maintenance = !!(await prepared.store.read()).pending
        }
        finally { release() }
        if (maintenance) {
          await evidence?.(stage, 'maintenance', { parentOperationId })
          app.setPath('userData', previousUserData)
          app.setPath('sessionData', previousSessionData)
          return false
        }
        allowReady?.()
        stage = 'service_start'
        void evidence?.(stage, 'pending', { parentOperationId })
        connection = await launcher.start(options)
      }
    }
    allowReady?.()
    if (!connection) {
      if (foreground)
        throw new Error('SERVICE_CONNECTION_UNAVAILABLE')
      app.exit(0)
      return true
    }
    let exitCode = 0
    try {
      if (installerExit && process.platform === 'win32') {
        const reply = await connection.peer.request('service.quitForInstall', { expectedServiceInstanceId: connection.discovery.serviceInstanceId }, 10000)
        // NSIS independently checks the processes. Don't keep this launcher in the
        // install directory while a user decides whether to cancel the request.
        if (!z.object({ accepted: z.literal(true) }).strict().safeParse(reply).success)
          exitCode = 1
      }
      else if (installerExit) {
        await connection.peer.request('service.stop', { expectedServiceInstanceId: connection.discovery.serviceInstanceId, commandId: randomUUID(), reason: 'maintenance' })
        await connection.waitForExit()
      }
      else if (foreground) {
        const { peer, discovery } = connection
        const corePid = discovery.process.pid
        const serviceInstanceId = discovery.serviceInstanceId
        context.serviceInstanceId = serviceInstanceId
        stage = 'open_desktop'
        void evidence?.(stage, 'pending', { corePid, serviceInstanceId, parentOperationId })
        const result = await peer.request('service.openDesktop', { expectedServiceInstanceId: serviceInstanceId, intent: { kind: 'tasks' } }, 145_000)
          .then(readLauncherOpenResult, (error: unknown) => ({ outcome: desktopRequestFailure(error, peer.closed), reply: undefined } as const))
        const { outcome, reply } = result
        context.outcome = outcome
        context.hostLaunchId = reply?.hostLaunchId
        if (needsLauncherRecovery(outcome)) {
          const failure = outcome === 'startup_failed' ? reply?.failure : undefined
          pendingFailure = { stage, code: failure?.code ?? `DESKTOP_OPEN_${outcome.toUpperCase()}`, sqliteCode: failure?.sqliteCode, corePid }
          throw new Error(pendingFailure.code)
        }
        await evidence?.(stage, outcome, { corePid, serviceInstanceId, parentOperationId, hostLaunchId: context.hostLaunchId })
        if (outcome !== 'visible')
          exitCode = 1
      }
    }
    finally { connection.peer.close(new Error('SERVICE_LAUNCHER_FINISHED')) }
    app.exit(exitCode)
  }
  catch (error) {
    allowReady?.()
    const failure = pendingFailure ?? readServiceStartupFailure(error, stage)
    if (failure.corePid && error instanceof Error && 'details' in error)
      context.serviceInstanceId = z.object({ serviceInstanceId: z.uuid() }).safeParse(error.details).data?.serviceInstanceId
    // A channel can close before the terminal reply is delivered. Never use a
    // previous instance's failure or turn an explicit cancellation into a popup.
    if (context.activeRoot && context.buildId && (context.outcome === 'channel_closed' || context.outcome === 'remote_error' || context.outcome === 'timeout' || stage === 'service_start')) {
      const core = await readCoreStartupRecord(context.activeRoot, context.buildId, context)
      if (core?.failure) {
        context.hostLaunchId = core.hostLaunchId
        context.outcome = 'startup_failed'
        failure.code = core.failure.code
        failure.sqliteCode = core.failure.sqliteCode
      }
      else if (core?.outcome === 'cancelled' || failure.code === 'SERVICE_START_CANCELLED') {
        context.outcome = 'cancelled'
      }
    }
    context.outcome ??= failure.code === 'SERVICE_START_TIMEOUT' ? 'timeout' : 'failed'
    const saved = evidence?.(stage, context.outcome, { corePid: failure.corePid, parentOperationId, serviceInstanceId: context.serviceInstanceId, hostLaunchId: context.hostLaunchId }, context.outcome === 'cancelled'
      ? undefined
      : {
          code: failure.code,
          cause: failure.causeCode,
          sqliteCode: failure.sqliteCode,
        })
    if (context.outcome !== 'cancelled') {
      process.stderr.write(`${failure.code}\n`)
      if (foreground)
        await presentFailure(context, failure)
    }
    if (saved)
      await Promise.race([saved, new Promise<void>(resolve => setTimeout(resolve, 250).unref())])
    app.exit(1)
  }
  return true
}

async function presentFailure(context: LauncherRecovery, failure: ServiceStartupFailure) {
  await app.whenReady()
  if ((process.platform === 'darwin' && app.getLoginItemSettings().wasOpenedAtLogin) || powerMonitor.getSystemIdleState(1) === 'locked')
    return
  const language = app.getLocale().toLowerCase().startsWith('zh') ? 'zh-CN' : 'en-US'
  try {
    const { showLauncherRecovery } = await import('./desktopServiceRecovery')
    await showLauncherRecovery(context, failure, language)
  }
  catch {
    const { message, detail, copyDetails } = serviceStartupFailureText(failure, language)
    try {
      const { response } = await dialog.showMessageBox({
        type: 'error',
        title: 'Lexora',
        message,
        detail,
        buttons: [translateDesktopNative(language, 'serviceStartupClose'), translateDesktopNative(language, 'copyDiagnosticDetails')],
        defaultId: 0,
        cancelId: 0,
      })
      if (response === 1)
        clipboard.writeText(copyDetails)
    }
    catch { dialog.showErrorBox(message, detail) }
  }
}

async function restartRecovery(allowReady?: () => void): Promise<boolean> {
  let exitCode = 0
  try {
    const paths = resolveDesktopRuntimePaths()
    if (process.platform === 'win32')
      app.setPath('sessionData', join(storageBootstrapRoot(paths.lexoraHome), 'launcher'))
    allowReady?.()
    const { readInheritedBootstrap } = await import('../runtime/platformHostBootstrap')
    const input = restartRecoverySchema.parse(await readInheritedBootstrap())
    const { failure, retry, buildId, parentOperationId, hostLaunchId, serviceInstanceId } = input
    await presentFailure({
      parentOperationId,
      buildId,
      hostLaunchId,
      serviceInstanceId,
      resolveRoot: () => readStorageBootstrap(paths.lexoraHome).state.activeRoot,
      retry: retry ? () => { exitCode = RESTART_RETRY_EXIT } : undefined,
    }, { ...failure, stage: 'service_start' })
  }
  catch {
    exitCode = 1
  }
  finally {
    allowReady?.()
    app.exit(exitCode)
  }
  return true
}

function desktopRequestFailure(error: unknown, closed: boolean): 'timeout' | 'remote_error' | 'channel_closed' | 'request_failed' {
  if (error instanceof RuntimeRequestTimeoutError)
    return 'timeout'
  if (error instanceof RuntimeRemoteError)
    return 'remote_error'
  return closed ? 'channel_closed' : 'request_failed'
}
