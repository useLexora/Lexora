import type { DesktopUpdateChannel, DesktopUpdateInstallation } from '../../shared/desktopUpdates'
import type { DesktopRuntimeHost } from '../app/DesktopRuntimeHost'
import type { DesktopWindowHost } from '../app/DesktopWindowHost'
import type { DesktopEnvironment } from '../app/typing'
import { readFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { app, ipcMain, shell } from 'electron'
import buddyVersion from '../../../buddy.version.json'
import { resolveBuddyProcessControl } from '../../../platform/native/nativeHost'
import { runsRpc } from '../../../shared/runs/runApi'
import { DESKTOP_IPC_CHANNELS } from '../../shared/desktopApi'
import { compareDesktopVersions, desktopUpdateActionSchema, desktopUpdateTargetSchema, isDesktopVersionAllowed } from '../../shared/desktopUpdates'
import { checkForDesktopUpdate } from '../desktopUpdateService'
import { assertTrustedSender } from '../ipc'
import { DesktopUpdateCache } from './DesktopUpdateCache'
import { DesktopUpdateDelivery } from './DesktopUpdateDelivery'
import { readDesktopUpdateFailure } from './DesktopUpdateFailure'
import { DesktopUpdatePolicy, readDesktopDistribution } from './DesktopUpdatePolicy'
import { DesktopUpdates } from './DesktopUpdates'
import { DesktopUpdateStore } from './DesktopUpdateStore'
import { isLinuxPackageFormat, linuxInstallerAvailable, linuxManualInstallation, manualRecoveryVersion, prepareLinuxInstaller } from './linuxInstaller'
import { MacUpdateInstaller } from './MacUpdateInstaller'
import { acknowledgeInstallation, installationResult, readInstallationReceipt } from './updateInstallation'
import { launchWindowsUpdateInstaller } from './windowsInstaller'

export function registerDesktopUpdates(environment: DesktopEnvironment, runtime: DesktopRuntimeHost, windows: DesktopWindowHost, requestInstall: (prepare: () => Promise<(() => void) | void>) => Promise<boolean>) {
  let activityRevision = 0
  let revision = 0
  let automaticDownload = runtime.config?.desktop.autoDownloadUpdates ?? true
  const automaticCheck = app.isPackaged && environment.paths.profile !== 'development' && !environment.isSmokeTest
  const metadata = app.isPackaged && environment.paths.profile !== 'development' ? JSON.parse(readFileSync(join(app.getAppPath(), 'package.json'), 'utf8')) : null
  const policy = new DesktopUpdatePolicy(readDesktopDistribution(metadata?.desktopDistribution, process.platform, process.arch))
  const directory = policy.capabilities.download ? join(environment.paths.lexoraHome, 'cache', 'updates') : null
  const downloadDirectory = directory ? join(directory, 'pending') : null
  const format = policy.distribution?.format
  const linuxHelper = process.platform === 'linux' && app.isPackaged ? resolveBuddyProcessControl({ appPath: app.getAppPath(), isPackaged: true, resourcesPath: process.resourcesPath }) : undefined
  const projectReceipt = (receipt: DesktopUpdateInstallation | null) => ({ receipt, result: installationResult(receipt, buddyVersion.version, format === 'nsis') })
  let installation = projectReceipt((isLinuxPackageFormat(format) || format === 'nsis') && directory ? readInstallationReceipt(directory) : null)
  if (isLinuxPackageFormat(format) && directory)
    policy.linuxInstallation = { available: linuxInstallerAvailable(linuxHelper, format), failedVersion: manualRecoveryVersion(installation.result) }
  const macInstaller = new MacUpdateInstaller(runtime.network.authenticateProxy)
  const delivery = new DesktopUpdateDelivery({
    directory,
    cache: directory ? new DesktopUpdateCache(directory, policy, buddyVersion.version) : undefined,
    get: runtime.network.get,
    getDownloadSettings: () => runtime.config?.downloads,
    isIncrementalEnabled: () => runtime.config?.desktop.incrementalUpdates ?? true,
    requestInstall,
    launchInstaller: async (path, update) => {
      if (!directory)
        throw new Error('UPDATE_INSTALL_UNAVAILABLE')
      if (format === 'dmg')
        return macInstaller.prepare(path, update, directory)
      const corePid = environment.platformHost ? runtime.service.state.pid : null
      if (format === 'nsis') {
        if (environment.platformHost && !corePid)
          throw new Error('UPDATE_INSTALL_UNAVAILABLE')
        return launchWindowsUpdateInstaller(path, update, directory, corePid)
      }
      if (isLinuxPackageFormat(format) && linuxHelper) {
        try {
          return await prepareLinuxInstaller({ helper: linuxHelper, format, directory, path, update, corePid, quit: () => app.quit() })
        }
        catch (error) {
          if (!(error instanceof Error && error.message === 'UPDATE_INSTALL_CANCELLED')) {
            installation = projectReceipt({ version: update.version, outcome: 'failed', reason: 'preparation', unread: false })
            policy.linuxInstallation.failedVersion = update.version
          }
          throw error
        }
      }
      throw new Error('UPDATE_INSTALL_UNAVAILABLE')
    },
    openPackage: async (path) => {
      if (await shell.openPath(path))
        throw new Error('UPDATE_PACKAGE_OPEN_FAILED')
    },
    reportFailure: (error, stage) => {
      if (stage === 'install')
        environment.events.publish({ component: 'desktop.updates', event: 'update.install.failed', level: 'warn', errorCode: 'UPDATE_INSTALL_UNAVAILABLE' })
      else
        environment.diagnostics.record({ scope: 'desktop', component: 'desktop.updates', event: 'update.download.failed', level: 'warn', error, errorCode: readDesktopUpdateFailure(error).code })
    },
  })
  const service = runtime.service
  const updates = new DesktopUpdates({
    currentVersion: buddyVersion.version,
    channel: runtime.config?.desktop.updateChannel ?? 'stable',
    automatic: automaticCheck,
    enabled: !!runtime.config?.desktop.onboardingCompleted && runtime.config.desktop.updateNotificationsEnabled,
    store: new DesktopUpdateStore(environment.paths.buddyHome),
    check: (signal, channel) => checkForDesktopUpdate({
      currentVersion: buddyVersion.version,
      channel,
      fetchRelease: runtime.network.get,
      signal,
      onRelease: (release, version, base) => delivery.discover(compareDesktopVersions(version, buddyVersion.version) > 0 || (version === buddyVersion.version && version === policy.linuxInstallation.failedVersion) ? policy.resolve(release, version, base) : { mode: 'release', reason: null, update: null, fallback: null }),
    }),
    canPresent: () => environment.startup.state.status === 'ready' && !!windows.window?.isFocused() && windows.window.isVisible(),
    isIdle: async () => {
      if (service.state.status !== 'ready')
        return false
      const revision = activityRevision
      const busy = runsRpc.isBusy.response.parse(await service.request(runsRpc.isBusy.method, {}, { timeoutMs: 5_000 }))
      return !busy && service.state.status === 'ready' && revision === activityRevision
    },
    reportFailure: failure => environment.events.publish({
      component: 'desktop.updates',
      event: failure ? 'update.check.failed' : 'update.background.failed',
      level: 'warn',
      errorCode: 'UPDATE_CHECK_FAILED',
      errorType: failure?.kind.replaceAll('-', '_'),
    }),
  })
  const snapshot = () => {
    const state = updates.state
    const current = delivery.state
    const { result } = installation
    return {
      ...state,
      revision,
      delivery: current,
      installation: result && isDesktopVersionAllowed(result.version, state.channel) ? result : null,
      downloadDirectory,
      manualInstallation: policy.distribution && current.version && downloadDirectory && ['ready', 'installing'].includes(current.status)
        ? linuxManualInstallation(policy.distribution, current.version, downloadDirectory)
        : undefined,
    }
  }
  const publish = () => {
    revision++
    const window = windows.window
    if (window && !window.isDestroyed())
      window.webContents.send(DESKTOP_IPC_CHANNELS.appUpdatesChanged, snapshot())
  }
  const reconcile = () => delivery.reconcile(updates.state.enabled && updates.state.notification?.revision === delivery.state.version, automaticDownload && !environment.isSmokeTest && environment.paths.profile !== 'test')
  const changes = updates.onDidChange(() => {
    reconcile()
    publish()
  })
  const downloadChanges = delivery.onDidChange(() => {
    reconcile()
    publish()
  })
  const config = runtime.configStore.onDidChange((change) => {
    if (change.kind === 'committed') {
      automaticDownload = change.config.desktop.autoDownloadUpdates
      if (change.config.desktop.updateChannel !== updates.state.channel) {
        delivery.discover({ mode: 'release', reason: null, update: null, fallback: null })
        void updates.setChannel(change.config.desktop.updateChannel).catch(() => environment.events.publish({ component: 'desktop.updates', event: 'update.channel.failed', level: 'warn', errorCode: 'UPDATE_STATE_UNAVAILABLE' }))
      }
      updates.setEnabled(change.config.desktop.onboardingCompleted && change.config.desktop.updateNotificationsEnabled)
      reconcile()
    }
  })
  const stopRuntime = service.onStateChange(() => {
    activityRevision++
  })
  const stopEvents = service.onNotification(({ method }) => {
    if (method === 'run.event')
      activityRevision++
  })
  const stopStartup = environment.startup.onStateChange(state => updates.setReady(state.status === 'ready'))
  updates.setReady(environment.startup.state.status === 'ready')
  const initialization = updates.start().then(() => delivery.restore(updates.state.result?.status === 'update_available' ? updates.state.result.latestVersion : policy.linuxInstallation.failedVersion === buddyVersion.version && isDesktopVersionAllowed(buddyVersion.version, updates.state.channel) ? buddyVersion.version : null))
  const channels: string[] = [DESKTOP_IPC_CHANNELS.appUpdatesState, DESKTOP_IPC_CHANNELS.appUpdatesAcknowledge, DESKTOP_IPC_CHANNELS.appUpdatesTakeReminder]
  ipcMain.handle(channels[0]!, async (event) => {
    assertTrustedSender(event, windows.window)
    await initialization
    // A locked desktop can leave the Host alive without a renderer. The supervisor
    // only knows that reopening failed after the foreground launcher has returned.
    const { receipt } = installation
    if (directory && receipt?.unread && !receipt.reopenFailed) {
      const latest = readInstallationReceipt(directory)
      if (latest?.reopenFailed && latest.version === receipt.version && latest.outcome === receipt.outcome) {
        installation = projectReceipt(latest)
        publish()
      }
    }
    return snapshot()
  })
  ipcMain.handle(channels[1]!, async (event, input: unknown) => {
    assertTrustedSender(event, windows.window)
    const action = desktopUpdateActionSchema.parse(input)
    if (action.action === 'installation-seen') {
      const { receipt, result } = installation
      if (directory && receipt && result?.unread && result.version === action.version && isDesktopVersionAllowed(action.version, updates.state.channel)) {
        const seen = await acknowledgeInstallation(directory, receipt)
        if (installation.receipt === receipt) {
          installation = projectReceipt(seen)
          publish()
        }
      }
      return snapshot()
    }
    const ignoredVersion = updates.state.ignoredVersion
    await updates.acknowledge(action)
    if (action.action === 'ignore' && updates.state.ignoredVersion === action.version && delivery.state.version === action.version)
      delivery.cancel()
    if (action.action === 'unignore' && ignoredVersion === action.version && updates.state.ignoredVersion === null) {
      delivery.resumeAutomaticDownload(action.version)
      reconcile()
    }
    return snapshot()
  })
  ipcMain.handle(channels[2]!, (event) => {
    assertTrustedSender(event, windows.window)
    return updates.takeReminder()
  })
  const register = (channel: string, operation: (input: unknown) => unknown) => {
    channels.push(channel)
    ipcMain.handle(channel, (event, input: unknown) => {
      assertTrustedSender(event, windows.window)
      return operation(input)
    })
  }
  const assertTarget = (input: unknown) => {
    const { version } = desktopUpdateTargetSchema.parse(input)
    if (version !== delivery.state.version || version !== updates.state.result?.latestVersion || !isDesktopVersionAllowed(version, updates.state.channel))
      throw new Error('UPDATE_TARGET_CHANGED')
  }
  register(DESKTOP_IPC_CHANNELS.appUpdatesDownload, (input) => {
    assertTarget(input)
    return delivery.download().catch((error: unknown) => {
      environment.diagnostics.record({ scope: 'desktop', component: 'desktop.updates', event: 'update.download.failed', level: 'warn', error, errorCode: readDesktopUpdateFailure(error).code })
      throw error
    })
  })
  register(DESKTOP_IPC_CHANNELS.appUpdatesCancelDownload, (input) => {
    assertTarget(input)
    delivery.cancel()
  })
  register(DESKTOP_IPC_CHANNELS.appUpdatesInstall, (input) => {
    assertTarget(input)
    return delivery.install()
  })
  register(DESKTOP_IPC_CHANNELS.appUpdatesOpenPackage, (input) => {
    assertTarget(input)
    return delivery.openPackage()
  })
  register(DESKTOP_IPC_CHANNELS.appUpdatesCacheSummary, () => delivery.cacheSummary())
  register(DESKTOP_IPC_CHANNELS.appUpdatesClearCache, () => delivery.clearCache())
  register(DESKTOP_IPC_CHANNELS.appUpdatesOpenDirectory, async () => {
    if (!downloadDirectory)
      throw new Error('UPDATE_DOWNLOAD_UNAVAILABLE')
    await mkdir(downloadDirectory, { recursive: true })
    if (await shell.openPath(downloadDirectory))
      throw new Error('DIRECTORY_OPEN_FAILED')
  })
  void initialization.catch(() => environment.events.publish({ component: 'desktop.updates', event: 'update.restore.failed', level: 'warn', errorCode: 'UPDATE_STATE_UNAVAILABLE' }))
  return {
    check: () => updates.check(),
    beginChannelChange: (channel?: DesktopUpdateChannel) => channel ? delivery.holdInstallation() : undefined,
    capabilities: { ...policy.capabilities, automaticCheck },
    async dispose() {
      stopStartup()
      stopEvents()
      stopRuntime()
      config.dispose()
      changes.dispose()
      downloadChanges.dispose()
      for (const channel of channels)
        ipcMain.removeHandler(channel)
      await delivery.dispose()
      await updates.dispose()
    },
  }
}
