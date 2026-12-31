import type { LocalServiceLaunchOptions } from '../../../platform/service/launchLocalService'
import type { ServiceStartupStage } from './desktopServiceFailure'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { app, dialog, powerMonitor } from 'electron'
import originalFs from 'original-fs'
import { z } from 'zod'
import { ensurePrivateDirectoriesSync } from '../../../platform/filesystem/privateDirectories'
import { RuntimeRemoteError, RuntimeRequestTimeoutError } from '../../../platform/ipc/runtimeRpcPeer'
import { resolveBuddyPrivateDirectories } from '../../../platform/native/nativeHost'
import { prepareLocalServiceLauncher } from '../../../platform/service/launchLocalService'
import { createPrivateStartupRecord, privateStartupRecordPath } from '../../../platform/service/privateStartupRecord'
import { storageBootstrapRoot } from '../../../platform/storage/StorageLocationStore'
import { acquireStorageRootLease } from '../../../platform/storage/StorageRootLease'
import { desktopOpenResultSchema } from '../../../shared/service/localServiceProtocol'
import { INSTALLER_EXIT_ARGUMENT, resolveDesktopLaunchIntent } from '../startupIntent'
import { prepareStorageBootstrap, readStorageBootstrap } from '../storage/storageBootstrap'
import { resolveDesktopRuntimePaths } from './desktopRuntimePaths'
import { readServiceStartupFailure, serviceStartupFailureText } from './desktopServiceFailure'

export async function startDesktopServiceEntry(allowReady?: () => void): Promise<boolean> {
  const platformHost = process.argv.includes('--lexora-platform-host')
  const maintenance = process.argv.includes('--lexora-storage-maintenance')
  if (platformHost || maintenance || process.env.LEXORA_BUDDY_SERVICE_MODE === 'utility' || (!app.isPackaged && process.env.LEXORA_BUDDY_SERVICE_MODE !== 'daemon')) {
    if (process.platform === 'win32')
      app.setPath('sessionData', join(storageBootstrapRoot(resolveDesktopRuntimePaths().lexoraHome), 'migration-session'))
    return false
  }
  const installerExit = process.argv.includes(INSTALLER_EXIT_ARGUMENT)
  let foreground = !installerExit && resolveDesktopLaunchIntent(process.argv) === 'foreground'
  let evidence: ReturnType<typeof createPrivateStartupRecord> | undefined
  let recordPath: string | undefined
  let stage: ServiceStartupStage = 'connect'
  try {
    const paths = resolveDesktopRuntimePaths()
    const previousUserData = app.getPath('userData')
    const previousSessionData = app.getPath('sessionData')
    if (process.platform === 'win32')
      app.setPath('sessionData', join(storageBootstrapRoot(paths.lexoraHome), 'launcher'))
    const releaseSetPath = app.isPackaged ? join(process.resourcesPath, 'release-set.json') : join(app.getAppPath(), '.output/release-set.json')
    const launcher = await prepareLocalServiceLauncher(releaseSetPath, paths.lexoraHome, installerExit ? 'quit_for_install' : 'launch', originalFs)
    const storage = readStorageBootstrap(paths.lexoraHome)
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
    if (foreground && launcher.buildId) {
      evidence = createPrivateStartupRecord(launcherData, 'launcher', launcher.buildId)
      recordPath = privateStartupRecordPath(launcherData, 'launcher')
      void evidence(stage, 'pending')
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
      void evidence?.(stage, 'pending')
      const release = acquireStorageRootLease(storage.state.activeRoot, options.leaseDirectory, resolveBuddyPrivateDirectories({ appPath: app.getAppPath(), resourcesPath: process.resourcesPath, isPackaged: app.isPackaged }))
      let maintenance: boolean
      try {
        const prepared = prepareStorageBootstrap(paths, resolveBuddyPrivateDirectories({ appPath: app.getAppPath(), resourcesPath: process.resourcesPath, isPackaged: app.isPackaged }))
        const { requestPersistenceUpgrade } = await import('../storage/requestPersistenceUpgrade')
        await requestPersistenceUpgrade(prepared)
        maintenance = !!(await prepared.store.read()).pending
      }
      finally { release() }
      if (maintenance) {
        await evidence?.(stage, 'maintenance')
        app.setPath('userData', previousUserData)
        app.setPath('sessionData', previousSessionData)
        return false
      }
      allowReady?.()
      stage = 'service_start'
      void evidence?.(stage, 'pending')
      connection = await launcher.start(options)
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
        const processes = { corePid: connection.discovery.process.pid }
        stage = 'open_desktop'
        void evidence?.(stage, 'pending', processes)
        const { peer, discovery } = connection
        const outcome = await peer.request('service.openDesktop', { expectedServiceInstanceId: discovery.serviceInstanceId, intent: { kind: 'tasks' } }, 145_000)
          .then(desktopOpenOutcome, (error: unknown) => desktopRequestFailure(error, peer.closed))
        await evidence?.('open_desktop', outcome, processes)
        if (outcome !== 'visible') {
          process.stderr.write(`DESKTOP_OPEN_${outcome.toUpperCase()}\n`)
          exitCode = 1
        }
      }
    }
    finally { connection.peer.close(new Error('SERVICE_LAUNCHER_FINISHED')) }
    app.exit(exitCode)
  }
  catch (error) {
    allowReady?.()
    const failure = readServiceStartupFailure(error, stage)
    await evidence?.(stage, failure.code === 'SERVICE_START_TIMEOUT' ? 'timeout' : 'failed', undefined, { code: failure.code, ...(failure.causeCode ? { cause: failure.causeCode } : {}) })
    process.stderr.write(`${failure.code}\n`)
    if (foreground) {
      await app.whenReady()
      if (!(process.platform === 'darwin' && app.getLoginItemSettings().wasOpenedAtLogin) && powerMonitor.getSystemIdleState(1) !== 'locked') {
        const language = app.getLocale().toLowerCase().startsWith('zh') ? 'zh-CN' : 'en-US'
        const text = serviceStartupFailureText(failure, language, recordPath)
        dialog.showErrorBox('Lexora', `${text.message}\n\n${text.detail}`)
      }
    }
    app.exit(1)
  }
  return true
}

function desktopRequestFailure(error: unknown, closed: boolean) {
  if (error instanceof RuntimeRequestTimeoutError)
    return 'timeout'
  if (error instanceof RuntimeRemoteError)
    return 'remote_error'
  return closed ? 'channel_closed' : 'request_failed'
}

function desktopOpenOutcome(raw: unknown) {
  const result = desktopOpenResultSchema.safeParse(raw)
  if (!result.success)
    return 'invalid_reply'
  const { accepted, uiReady, targetVisible, visible, focused, reason } = result.data
  if (!accepted)
    return uiReady || targetVisible || visible || focused ? 'invalid_reply' : reason === 'locked' ? 'locked' : 'refused'
  if (reason)
    return 'invalid_reply'
  if (!visible)
    return 'hidden'
  if (!uiReady)
    return 'ui_not_ready'
  return targetVisible ? 'visible' : 'target_not_visible'
}
