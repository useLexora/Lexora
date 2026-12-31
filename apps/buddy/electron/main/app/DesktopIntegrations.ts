import type { BrowserWindow } from 'electron'
import type { EventSnapshot } from '../../../shared/events/eventTypes'
import type { LexoraConfig } from '../../shared/desktopApi'
import type { BrowserIntegration } from '../browser/BrowserIntegration'
import type { ExecuteDesktopCommand } from '../desktopCommands'
import type { DesktopTrayController } from '../tray'
import type { DesktopRuntimeHost } from './DesktopRuntimeHost'
import type { DesktopWindowHost } from './DesktopWindowHost'
import type { DesktopEnvironment } from './typing'
import { homedir } from 'node:os'
import { basename, join, posix } from 'node:path'
import process from 'node:process'
import { app, dialog, nativeTheme, Notification, shell } from 'electron'
import { z } from 'zod'
import buddyVersion from '../../../buddy.version.json'
import { FileIconThemeService } from '../../../platform/icons/FileIconThemeService'
import { resolveBuddyTerminal } from '../../../platform/native/nativeHost'
import { combineSpeechBackends } from '../../../platform/speech/combineSpeechBackends'
import { ThemeService } from '../../../platform/themes/ThemeService'
import { artifactsRpc } from '../../../shared/artifacts/artifactApi'
import { CONVERSATION_CHANGED, conversationSchema } from '../../../shared/conversation/conversationApi'
import { conversationCleanupRpc } from '../../../shared/conversation/conversationCleanupApi'
import { readDiagnosticError } from '../../../shared/diagnostics/applicationDiagnostic'
import { extensionActionRpc } from '../../../shared/extensions/extensionActionApi'
import { extensionAgentRpc } from '../../../shared/extensions/extensionAgent'
import { extensionJsonSchema } from '../../../shared/extensions/extensionApi'
import { EXTENSION_REVIEW_REQUEST } from '../../../shared/extensions/extensionAuthoring'
import { extensionCapabilitiesRpc, extensionCapabilityApplyRpc, extensionCapabilityImpactSchema, extensionMcpViewRpc } from '../../../shared/extensions/extensionCapabilities'
import { extensionChatRpc } from '../../../shared/extensions/extensionChat'
import { extensionConditionSnapshotRpc } from '../../../shared/extensions/extensionConditionContext'
import { extensionShellRpc } from '../../../shared/extensions/extensionShell'
import { extensionSkillsRpc } from '../../../shared/extensions/extensionSkills'
import { localDocumentRpc } from '../../../shared/files/localDocumentApi'
import { taskFilesRpc } from '../../../shared/files/taskFileApi'
import { messageChannelsChanged } from '../../../shared/messageChannels/messageChannelApi'
import { providerNotifications, providersRpc } from '../../../shared/providers/providerApi'
import { workspaceRuntimeChecksumDirectory } from '../../../shared/releases/workspaceRuntime'
import { runNotifications } from '../../../shared/runs/runApi'
import { inferenceLeaseRpc } from '../../../shared/runtime/desktopHostRequests'
import { spaceFilesRpc, spaceTextDocumentSchema } from '../../../shared/spaces/spaceFileApi'
import { DESKTOP_IPC_CHANNELS } from '../../shared/desktopApi'
import { createLocalPreviewReader } from '../attachmentProtocol'
import { registerBrowserDesktopIpc } from '../browser/registerBrowserDesktopIpc'
import { registerContextPanelIpc } from '../context-panel/registerContextPanelIpc'
import { createDesktopCommandExecutor } from '../desktopCommands'
import { translateDesktopNative } from '../desktopNativeI18n'
import { DesktopNotificationService } from '../DesktopNotificationService'
import { ApplicationLogReader } from '../diagnostics/ApplicationLogReader'
import { readAuthorizedFileResource, readSpaceFileResource } from '../extensions/readSpaceFileResource'
import { registerExtensionIpc } from '../extensions/registerExtensionIpc'
import { createFeedbackIssueUrl } from '../feedbackIssue'
import { registerImageIpc } from '../images/registerImageIpc'
import { registerImagePreviewIpc } from '../images/registerImagePreviewIpc'
import { registerImageSessionIpc } from '../images/registerImageSessionIpc'
import { registerOcrIpc } from '../images/registerOcrIpc'
import { registerDesktopIpc } from '../ipc'
import { registerLocalChatIpc } from '../localChatIpc'
import { DesktopNotificationInbox } from '../notifications/DesktopNotificationInbox'
import { NotificationAudioPlayer } from '../notifications/NotificationAudioPlayer'
import { NotificationSoundLibrary } from '../notifications/NotificationSoundLibrary'
import { NotificationSoundService } from '../notifications/NotificationSoundService'
import { registerDesktopNotificationIpc } from '../notifications/registerDesktopNotificationIpc'
import { registerNotificationSoundIpc } from '../notifications/registerNotificationSoundIpc'
import { ProductDesktopGateway } from '../productProtocol/ProductDesktopGateway'
import { registerDraftRecoveryIpc } from '../productProtocol/registerDraftRecoveryIpc'
import { SpaceDirectorySelectionLedger } from '../spaceDirectorySelections'
import { createProviderSpeechBackend } from '../speech/createProviderSpeechBackend'
import { registerSpeechIpc } from '../speech/registerSpeechIpc'
import { registerStorageIpc } from '../storage/registerStorageIpc'
import { StorageBackupService } from '../storage/StorageBackupService'
import { registerSyncIpc } from '../sync/registerSyncIpc'
import { registerTerminalIpc } from '../terminal/registerTerminalIpc'
import { resolveTerminalLaunch } from '../terminal/resolveTerminalLaunch'
import { registerFileIconIpc } from '../themes/registerFileIconIpc'
import { registerThemeIpc } from '../themes/registerThemeIpc'
import { createDesktopTray } from '../tray'
import { registerDesktopUpdates } from '../updates/registerDesktopUpdates'
import { registerWorkbenchIpc } from '../workbench/registerWorkbenchIpc'
import { WorkbenchStateStore } from '../workbench/WorkbenchStateStore'
import { registerApplicationLogIpc } from './registerApplicationLogIpc'
import { registerPerformanceIpc } from './registerPerformanceIpc'
import { registerSshWorkspaceIpc } from './registerSshWorkspaceIpc'
import { registerStartupIpc } from './registerStartupIpc'
import { registerWorkspaceRuntimeIpc } from './registerWorkspaceRuntimeIpc'
import { registerWslWorkspaceIpc } from './registerWslWorkspaceIpc'

const browserArtifactEntrySchema = z.object({
  entryPath: z.string().min(1).max(32_768),
  rootPath: z.string().min(1).max(32_768),
}).strict()

export class DesktopIntegrations {
  readonly executeCommand: ExecuteDesktopCommand
  readonly #environment: DesktopEnvironment
  readonly #runtime: DesktopRuntimeHost
  readonly #windows: DesktopWindowHost
  readonly #browser: BrowserIntegration
  readonly #requestQuit: () => void
  readonly #requestRestart: () => void
  readonly #requestInstall: (prepare: () => Promise<(() => void) | void>) => Promise<boolean>
  readonly #subscriptions: Array<() => void | Promise<void>> = []
  #tray: DesktopTrayController | null = null
  #detachDesktop: (() => Promise<void>) | undefined

  constructor(environment: DesktopEnvironment, runtime: DesktopRuntimeHost, windows: DesktopWindowHost, browser: BrowserIntegration, requestQuit: () => void, requestRestart: () => void, requestInstall: (prepare: () => Promise<(() => void) | void>) => Promise<boolean>) {
    this.#environment = environment
    this.#runtime = runtime
    this.#windows = windows
    this.#browser = browser
    this.#requestQuit = requestQuit
    this.#requestRestart = requestRestart
    this.#requestInstall = requestInstall
    this.executeCommand = createDesktopCommandExecutor({
      getWindow: () => windows.window,
      isDeveloperToolsEnabled: () => runtime.config?.desktop.developerToolsEnabled ?? false,
      logDirectory: environment.paths.logs,
      openExternal: url => shell.openExternal(url),
      openPath: path => shell.openPath(path),
      requestQuit,
    })
  }

  async applyConfig(config: LexoraConfig): Promise<void> {
    this.#tray?.setLanguage(config.desktop.language)
    this.#windows.applyConfig(config)
    await this.#runtime.applyConfig(config)
    await this.#browser.host?.updateActivity()
  }

  attachDesktop(): void {
    if (this.#tray)
      return
    const { paths, appIcon } = this.#environment
    const runtime = this.#runtime
    const windows = this.#windows
    this.#tray = createDesktopTray({
      appName: paths.appName,
      iconPath: appIcon.trayPath,
      profile: appIcon.usesDefault ? paths.profile : undefined,
      language: runtime.language,
      onOpenDesktop: () => windows.show(),
      onQuit: this.#requestQuit,
      onRestart: this.#requestRestart,
    })
  }

  async detachDesktop(): Promise<void> {
    this.#runtime.sshPasswords.clear()
    this.destroyTray()
    await this.#detachDesktop?.()
  }

  async start(): Promise<void> {
    const { paths, diagnostics } = this.#environment
    const runtime = this.#runtime
    const windows = this.#windows
    const service = runtime.service
    const { appIcon } = this.#environment
    const iconError = (error: unknown) => diagnostics.record({ scope: 'desktop', level: 'warn', event: 'app_icon.unavailable', ...readDiagnosticError(error) })
    const { onboardingCompleted, appIconGuideSeen } = runtime.config!.desktop
    await appIcon.initialize({ isSmokeTest: this.#environment.isSmokeTest, inheritClassic: onboardingCompleted && !appIconGuideSeen }, iconError)
    if (!appIcon.usesDefault && process.platform !== 'darwin') {
      const applyWindowIcon = (_event: Electron.Event, window: BrowserWindow) => {
        if (process.platform === 'win32' && appIcon.systemIcon) {
          try {
            window.setAppDetails({
              appId: paths.desktopName,
              appIconPath: appIcon.systemIcon,
              appIconIndex: 0,
              relaunchCommand: `"${process.execPath}"`,
              relaunchDisplayName: paths.appName,
            })
          }
          catch (error) { iconError(error) }
        }
        window.once('show', () => {
          if (window !== windows.window && !window.isDestroyed()) {
            try {
              window.setIcon(appIcon.path)
            }
            catch (error) { iconError(error) }
          }
        })
      }
      app.on('browser-window-created', applyWindowIcon)
      this.#subscriptions.push(() => {
        app.off('browser-window-created', applyWindowIcon)
      })
    }
    const fileIcons = new FileIconThemeService(async (preference, guard) => {
      await runtime.configStore.update({ desktop: { fileIconTheme: preference } }, config => this.applyConfig(config), guard)
    }, this.#environment.events.publish)
    fileIcons.applyPreference(runtime.config!.desktop.fileIconTheme)
    this.#subscriptions.push(() => fileIcons.dispose())
    this.#subscriptions.push(registerFileIconIpc(fileIcons, () => windows.window))
    this.#subscriptions.push(runtime.configStore.onDidChange((change) => {
      if (change.kind === 'committed')
        fileIcons.applyPreference(change.config.desktop.fileIconTheme)
    }).dispose)
    const themes = new ThemeService(paths.buddyHome, async (preference, assertCurrent) => {
      await runtime.configStore.update({ desktop: { theme: preference } }, config => this.applyConfig(config), assertCurrent)
    }, {
      readSystemDark: () => {
        nativeTheme.themeSource = 'system'
        return nativeTheme.shouldUseDarkColors
      },
      record: this.#environment.events.publish,
    })
    this.#subscriptions.push(runtime.configStore.onDidChange((change) => {
      if (change.kind === 'committed')
        themes.applyPreference(change.config.desktop.theme)
    }).dispose)
    this.#subscriptions.push(() => themes.dispose())
    await themes.initialize(runtime.config!.desktop.theme, nativeTheme.shouldUseDarkColors)
    const player = new NotificationAudioPlayer()
    const soundLibrary = new NotificationSoundLibrary({ home: paths.buddyHome, configStore: runtime.configStore, applyConfig: config => this.applyConfig(config) })
    const sounds = new NotificationSoundService({ player, library: soundLibrary, getPreferences: () => runtime.config!.desktop.notificationSound })
    const notifications = new DesktopNotificationService({
      createNotification(input) {
        const notification = new Notification(appIcon.usesDefault ? input : { ...input, icon: appIcon.path })
        return {
          onClick: listener => notification.once('click', listener),
          onShow: listener => notification.once('show', listener),
          onFailed: listener => notification.once('failed', listener),
          show: () => notification.show(),
          close: () => notification.close(),
        }
      },
      getSoundSelection: () => runtime.config!.desktop.notificationSound.selected,
      playSound: (isEligible, source) => {
        void sounds.playNotification(isEligible, { throttle: source !== 'test' }).catch((error) => {
          diagnostics.record({ scope: 'desktop', level: 'warn', event: 'notification.audio_play.failed', error })
        })
      },
      getLanguage: () => runtime.language,
      getSettings: () => runtime.config!.desktop,
      isSupported: () => Notification.isSupported(),
      isWindowFocused: () => windows.window?.isFocused() ?? false,
      openApp: () => windows.show(),
      openTarget: target => windows.openTarget(target),
      request: (method, input, options) => service.request(method, input, options),
    })
    this.#subscriptions.push(() => notifications.dispose(), () => sounds.dispose())
    this.#subscriptions.push(service.onStateChange((state) => {
      if (state.status !== 'ready')
        notifications.disconnect()
    }))
    const extensions = registerExtensionIpc({
      readLegacyGitExecutable: () => runtime.configStore.readLegacyGitExecutable(),
      workspaceProgram: async (input, signal) => spaceFilesRpc.workspaceProgram.response.parse(await service.request(spaceFilesRpc.workspaceProgram.method, input, { signal, timeoutMs: null })),
      documents: {
        commit: async (input, signal) => localDocumentRpc.commit.response.parse(await service.request(localDocumentRpc.commit.method, input, { signal, timeoutMs: null })),
        query: async input => localDocumentRpc.query.response.parse(await service.request(localDocumentRpc.query.method, input, { timeoutMs: null })),
        resolve: async (source, signal) => {
          const location = source.kind === 'artifact'
            ? artifactsRpc.locate.response.parse(await service.request(artifactsRpc.locate.method, { artifactId: source.artifactId }, { signal }))
            : source.kind === 'space'
              ? spaceFilesRpc.locate.response.parse(await service.request(spaceFilesRpc.locate.method, source.target, { signal }))
              : taskFilesRpc.locate.response.parse(await service.request(taskFilesRpc.locate.method, source.target, { signal }))
          if (location.kind !== 'file')
            throw new Error('EXTENSION_DOCUMENT_UNAVAILABLE')
          return location.path
        },
        reveal: async (path) => { shell.showItemInFolder(path) },
      },
      inferenceRequest: runtime.network.request,
      network: { request: runtime.network.request },
      inferenceAdmission: async (extensionId, invocationId, signal, parentInvocationId) => {
        const release = async () => {
          await service.requestHost(inferenceLeaseRpc.release, { invocationId }, { timeoutMs: 10000 })
        }
        try {
          await service.requestHost(inferenceLeaseRpc.acquire, { extensionId, invocationId, ...(parentInvocationId ? { parentInvocationId } : {}) }, { signal, timeoutMs: null })
        }
        catch (error) {
          await release().catch(() => {})
          throw error
        }
        return release
      },
      fileIcons,
      themes,
      record: this.#environment.events.publish,
      home: paths.buddyHome,
      launchLocation: { dataRoot: paths.lexoraHome, privateDirectoriesExecutable: this.#environment.storage.privateDirectoriesExecutable },
      version: buddyVersion.version,
      developmentDirectory: !app.isPackaged && paths.profile === 'test' ? process.env.LEXORA_EXTENSION_DEVELOPMENT_PATH : undefined,
      getWindow: () => windows.window,
      get: runtime.network.get,
      getDownloadSettings: () => runtime.config?.downloads,
      getLanguage: () => runtime.language,
      showExtensionNotification: (input, signal, isCurrent) => notifications.showExtension(input, signal, isCurrent),
      conditionRuntime: async (input, signal) => extensionConditionSnapshotRpc.response.parse(await service.requestHost(extensionConditionSnapshotRpc.method, input, { signal, timeoutMs: 5000 })),
      conversationCleanup: {
        list: async input => conversationCleanupRpc.list.response.parse(await service.request(conversationCleanupRpc.list.method, input)),
        delete: async input => conversationCleanupRpc.delete.response.parse(await service.request(conversationCleanupRpc.delete.method, input, { timeoutMs: null })),
      },
      taskActions: async () => extensionActionRpc.list.response.parse(await service.request(extensionActionRpc.list.method, {})),
      invokeTaskAction: async input => extensionActionRpc.invoke.response.parse(await service.request(extensionActionRpc.invoke.method, input, { timeoutMs: null })),
      modelsChanged: () => service.notify(extensionChatRpc.changed, {}),
      agentChanged: catalog => service.notify(extensionAgentRpc.changed, catalog),
      shellsChanged: () => service.notify(extensionShellRpc.changed, {}),
      skillsChanged: () => service.notify(extensionSkillsRpc.changed, {}),
      capabilitiesChanged: () => service.notify(extensionCapabilitiesRpc.changed, {}),
      capabilityImpact: async extensionId => extensionCapabilityImpactSchema.parse(await service.requestHost(extensionCapabilitiesRpc.impact, { extensionId })),
      mcp: async (method, input, signal) => {
        const rpc = extensionMcpViewRpc[method]
        return rpc.response.parse(await service.requestHost(rpc.method, input, { signal }))
      },
      syncCapabilities: async (descriptors, clearExtensionId) => {
        extensionCapabilityApplyRpc.response.parse(await service.requestHost(extensionCapabilitiesRpc.apply, { descriptors, clearExtensionId }))
      },
      agentRequest: async (input, signal) => extensionJsonSchema.parse(await service.requestHost(extensionAgentRpc.request, input, { signal, timeoutMs: null })),
      readResource: (target, signal, request) => readSpaceFileResource(target, signal, async input => spaceFilesRpc.locate.response.parse(await service.request(spaceFilesRpc.locate.method, input, { signal })), request),
      readTaskFileResource: async (target, signal, request) => {
        let name = ''
        const response = await readAuthorizedFileResource(target, signal, async (input) => {
          const location = taskFilesRpc.locate.response.parse(await service.request(taskFilesRpc.locate.method, input, { signal }))
          name = basename(location.path)
          return location
        }, request)
        return { name, response }
      },
      readArtifactResource: async (artifactId, signal, request) => {
        let name = ''
        const response = await readAuthorizedFileResource(artifactId, signal, async (id) => {
          const location = artifactsRpc.locate.response.parse(await service.request(artifactsRpc.locate.method, { artifactId: id }, { signal }))
          name = basename(location.path)
          return location
        }, request)
        return { name, response }
      },
      readText: async (target, signal) => spaceTextDocumentSchema.parse(await service.request('spaceFiles.readDocument', target, { signal })).text,
    })
    this.#subscriptions.push(registerImageSessionIpc(() => windows.window, runtime.imagePreviews, createLocalPreviewReader(service, runtime.sshHosts), runtime.network))
    this.#subscriptions.push(registerImagePreviewIpc(() => windows.window))
    this.#subscriptions.push(registerImageIpc({ getWindow: () => windows.window, config: runtime.configStore, applyConfig: config => this.applyConfig(config), request: (method, input) => service.request(method, input) }))
    this.#subscriptions.push(registerOcrIpc(() => windows.window, runtime.ocr))
    runtime.speechModels = () => extensions.speech?.list() ?? Promise.resolve([])
    this.#subscriptions.push(() => {
      runtime.speechModels = undefined
    })
    const speech = createProviderSpeechBackend({
      request: (method, input, signal) => service.requestHost(method, input, { signal }),
      onChanged: (listener) => {
        const stopNotification = service.onNotification(notification => notification.method === providerNotifications.changed.method && listener())
        const stopState = service.onStateChange((state) => {
          if (state.status === 'ready')
            listener()
        })
        return () => {
          stopNotification()
          stopState()
        }
      },
      preferences: async () => (await runtime.configStore.read()).desktop.speech ?? {},
      transport: runtime.network.request,
    })
    const speechBackends = combineSpeechBackends([speech, ...(extensions.speech ? [extensions.speech] : [])])
    const speechBackend = {
      ...speechBackends,
      list: async () => {
        const models = await speechBackends.list()
        const providers = providersRpc.list.response.parse(await service.request(providersRpc.list.method, {}))
        const registered = providersRpc.listModels.response.parse(await service.request(providersRpc.listModels.method, {}))
        return models.map(model => ({ ...model, supported: model.supported && (!model.providerId || (!!providers.find(provider => provider.id === model.providerId)?.enabled && registered.some(item => item.providerId === model.providerId && item.modelId === model.modelId && item.enabled && item.available))) }))
      },
    }
    this.#subscriptions.push(registerSpeechIpc({ getWindow: () => windows.window, config: runtime.configStore, applyConfig: config => this.applyConfig(config), backend: speechBackend }))
    this.#subscriptions.push(extensions.dispose)
    await extensions.themesReady.catch(() => {})
    this.#subscriptions.push(registerThemeIpc(themes, () => windows.window, colors => windows.setThemeColors(colors)))
    this.#subscriptions.push(service.onStateChange(() => extensions.conditions.invalidate({ inputs: ['runtime.models', 'runtime.task'] })))
    this.#detachDesktop = extensions.detachDesktop
    runtime.inspectExtension = extensions.inspect
    runtime.extensionAgent = extensions.agent
    runtime.extensionStorage = extensions
    runtime.extensionInference = extensions.inference
    runtime.extensionShells = extensions.shells
    runtime.extensionSkills = extensions.skills
    runtime.extensionCapabilities = extensions.capabilities
    runtime.extensionMessageChannels = extensions.messageChannels
    const notifyChannelChanges = () => service.notify(messageChannelsChanged.method, {})
    this.#subscriptions.push(extensions.messageChannels.subscribeChanged(notifyChannelChanges))
    notifyChannelChanges()
    service.notify(extensionShellRpc.changed, {})
    service.notify(extensionSkillsRpc.changed, {})
    service.notify(extensionCapabilitiesRpc.changed, {})
    service.notify(extensionChatRpc.changed, {})
    this.#subscriptions.push(service.onStateChange((state) => {
      if (state.status !== 'ready')
        void extensions.inference.reset().catch(() => {})
      else
        service.notify(extensionChatRpc.changed, {})
    }))
    this.#subscriptions.push(() => {
      runtime.inspectExtension = null
      runtime.extensionAgent = null
      runtime.extensionStorage = null
      runtime.extensionInference = null
      runtime.extensionShells = null
      runtime.extensionSkills = null
      runtime.extensionCapabilities = null
      runtime.extensionMessageChannels = null
    })
    this.#subscriptions.push(registerWorkbenchIpc(new WorkbenchStateStore(paths.buddyHome), () => windows.window))
    this.#subscriptions.push(registerContextPanelIpc(runtime.contextPanel, () => windows.window))
    const sshHosts = runtime.sshHosts
    const terminals = registerTerminalIpc({
      authorizeSsh: workspace => sshHosts.authorize(workspace),
      getWindow: () => windows.window,
      executable: () => resolveBuddyTerminal({ appPath: app.getAppPath(), isPackaged: app.isPackaged, resourcesPath: process.resourcesPath }),
      resolveLaunch: (target, window, signal) => resolveTerminalLaunch(target, {
        request: (method, input) => service.request(method, input, { signal, timeoutMs: 180_000 }),
        pickDirectory: async () => {
          const result = await dialog.showOpenDialog(window, { properties: ['openDirectory'] })
          return result.canceled ? null : result.filePaths[0] ?? null
        },
        device: {
          homeDirectory: homedir,
          sshHosts,
          get: runtime.network.get,
          settings: runtime.config?.downloads,
          async confirmSshInstall(workspace, arch, size, version) {
            const language = runtime.language
            const prompt = {
              type: 'question' as const,
              message: translateDesktopNative(language, 'sshTerminalInstall'),
              detail: [
                translateDesktopNative(language, 'sshTerminalInstallDetail'),
                `${workspace.user}@${workspace.name ?? workspace.alias}`,
                posix.join(workspace.home, '.local/share/lexora/workspace-runtime'),
                `${version} · ${arch} · ${size.toLocaleString(language)} B`,
              ].join('\n'),
              buttons: [translateDesktopNative(language, 'cancel'), translateDesktopNative(language, 'installAndContinue')],
              defaultId: 0,
              cancelId: 0,
              noLink: true,
              signal,
            }
            const result = await (window.isVisible() ? dialog.showMessageBox(window, prompt) : dialog.showMessageBox(prompt))
            return result.response === 1
          },
          runtimeDirectory: join(paths.buddyHome, '..', 'cache', 'workspace-runtime'),
          developmentDirectory: app.isPackaged ? undefined : join(app.getAppPath(), workspaceRuntimeChecksumDirectory),
          version: buddyVersion.version,
          signal,
        },
      }),
    })
    runtime.terminalAgent = terminals.agent
    this.#subscriptions.push(() => {
      runtime.terminalAgent = null
      return terminals.dispose()
    })
    this.#subscriptions.push(registerStartupIpc(this.#environment.startup, () => windows.window))
    this.#subscriptions.push(registerApplicationLogIpc(new ApplicationLogReader(paths.logs, diagnostics.launchId, homedir()), () => windows.window, event => diagnostics.record(event), () => diagnostics.flushWithin(1000)))
    this.#subscriptions.push(registerPerformanceIpc(runtime, () => windows.window, this.#environment.events.publish))
    if (!this.#environment.platformHost)
      this.attachDesktop()
    this.#subscriptions.push(registerNotificationSoundIpc({ player, library: soundLibrary, sounds, getWindow: () => windows.window }))
    const soundConfiguration = (config: EventSnapshot<LexoraConfig>) => JSON.stringify([config.desktop.notificationSound, config.desktop.notificationsEnabled, config.desktop.subtaskNotificationsEnabled, config.desktop.notifyWhenFocused])
    let soundSettings = soundConfiguration(runtime.config!)
    this.#subscriptions.push(runtime.configStore.onDidChange((change) => {
      if (change.kind !== 'committed')
        return
      const next = soundConfiguration(change.config)
      if (next === soundSettings)
        return
      soundSettings = next
      void sounds.settingsChanged().catch((error) => {
        diagnostics.record({ scope: 'desktop', level: 'warn', event: 'notification.audio_stop.failed', error })
      })
    }).dispose)
    this.#subscriptions.push(registerDesktopNotificationIpc({ notifications, getWindow: () => windows.window }))
    this.#subscriptions.push(service.onNotification((notification) => {
      if (notification.method === providerNotifications.changed.method)
        extensions.conditions.invalidate({ inputs: ['runtime.models'] })
      if (notification.method === CONVERSATION_CHANGED) {
        const task = conversationSchema.safeParse(notification.params)
        if (task.success)
          extensions.conditions.invalidate({ inputs: ['runtime.task', 'runtime.models'], taskId: task.data.id })
      }
      if (notification.method === runNotifications.event.method) {
        const event = runNotifications.event.params.safeParse(notification.params)
        if (event.success && /^(?:run\.(?:started|completed|failed|cancelled)|approval\.(?:requested|resolved))$/.test(event.data.type))
          extensions.conditions.invalidate({ inputs: ['runtime.task'] })
      }
      if (notification.method === EXTENSION_REVIEW_REQUEST) {
        const input = z.object({ path: z.string().min(1).max(4096) }).strict().safeParse(notification.params)
        if (input.success) {
          void extensions.reviewPackage(input.data.path).catch((error) => {
            diagnostics.record({ scope: 'desktop', level: 'warn', event: 'extension.review.failed', error })
          })
        }
      }
      if (notification.method === 'desktop.open')
        windows.show()
      void notifications.handle(notification).catch((error) => {
        diagnostics.record({ scope: 'desktop', level: 'warn', event: 'notification.failed', error })
      })
    }))
    const updates = registerDesktopUpdates(this.#environment, runtime, windows, this.#requestInstall)
    this.#subscriptions.push(updates.dispose)
    const spaceDirectorySelections = new SpaceDirectorySelectionLedger()
    this.#subscriptions.push(registerSshWorkspaceIpc(runtime, paths.buddyHome, () => windows.window, spaceDirectorySelections, sshHosts, terminals.disconnectSsh))
    this.#subscriptions.push(registerWorkspaceRuntimeIpc(runtime, paths.lexoraHome, () => windows.window))
    if (process.platform === 'win32')
      this.#subscriptions.push(registerWslWorkspaceIpc(runtime, paths.lexoraHome, () => windows.window, spaceDirectorySelections))
    const backups = new StorageBackupService(this.#environment, () => windows.window, runtime)
    this.#subscriptions.push(() => backups.dispose())
    this.#subscriptions.push(await registerSyncIpc(paths.lexoraHome, runtime.network, () => windows.window, backups, this.#environment.storage.privateDirectoriesExecutable))
    this.#subscriptions.push(registerStorageIpc(this.#environment, () => windows.window, backups, this.#requestRestart))
    registerDesktopIpc({
      appIcon,
      getSandboxStatus: () => this.#runtime.getSandboxStatus(),
      setupSandbox: () => this.#runtime.setupSandbox(),
      checkForUpdates: updates.check,
      beginConfigUpdate: patch => updates.beginChannelChange(patch.desktop?.updateChannel),
      updateCapabilities: updates.capabilities,
      configPath: paths.configPath,
      runtimeProfile: paths.profile,
      configStore: runtime.configStore,
      executeCommand: this.executeCommand,
      getWindow: () => windows.window,
      onConfigUpdated: config => this.applyConfig(config),
      openFeedbackIssue: feedback => shell.openExternal(createFeedbackIssueUrl(feedback)),
      openReleasePage: url => shell.openExternal(url),
    })
    const configNotifications = runtime.configStore.onDidChange((change) => {
      if (change.kind === 'committed' && windows.window && !windows.window.isDestroyed())
        windows.window.webContents.send(DESKTOP_IPC_CHANNELS.settingsChanged, change.config)
    })
    this.#subscriptions.push(() => configNotifications.dispose())
    this.#subscriptions.push(registerBrowserDesktopIpc({
      presentation: this.#browser,
      passwords: this.#browser.passwords,
      data: this.#browser.data,
      screenshots: this.#browser.screenshots,
      getHost: () => this.#browser.host,
      getWindow: () => windows.window,
      resolveArtifactEntry: async input => browserArtifactEntrySchema.parse(await service.request('artifacts.resolveBrowserEntry', input)),
      resolveFileEntry: async input => taskFilesRpc.resolveBrowser.response.parse(await service.request(taskFilesRpc.resolveBrowser.method, input)),
    }))
    const reportNotificationError = () => diagnostics.record({
      scope: 'desktop',
      component: 'desktop.notifications',
      level: 'warn',
      event: 'notifications.sync.failed',
    })
    const notificationInbox = new DesktopNotificationInbox(join(paths.lexoraHome, 'device/notification-attention.json'), reportNotificationError)
    this.#subscriptions.push(() => notificationInbox.dispose())
    const productGateway = process.env.LEXORA_BUDDY_STORAGE_AUTHORITY === 'sqlite'
      ? new ProductDesktopGateway(service, join(paths.lexoraHome, 'device/product-outbox'), buddyVersion.version, notificationInbox, reportNotificationError)
      : null
    if (productGateway)
      this.#subscriptions.push(() => productGateway.dispose())
    this.#subscriptions.push(registerDraftRecoveryIpc({
      directory: join(paths.lexoraHome, 'device/renderer-drafts'),
      getWindow: () => windows.window,
      identity: async () => productGateway ? productGateway.getIdentity() : null,
    }))
    this.#subscriptions.push(registerLocalChatIpc({
      messageChannels: extensions.messageChannels,
      spaceDirectorySelections,
      notificationInbox,
      recordDiagnostic: this.#environment.events.scope({ component: 'desktop.gateway' }).publish,
      readWebCredential: () => runtime.readWebCredential(),
      getLanguage: () => runtime.language,
      getWindow: () => windows.window,
      openModelSnapshotDirectory: async () => {
        try {
          const error = await shell.openPath(paths.agentDirectory)
          if (error)
            throw new Error(error)
        }
        catch (error) {
          diagnostics.record({
            scope: 'desktop',
            component: 'desktop.gateway',
            level: 'warn',
            event: 'model_snapshot.directory_open.failed',
            errorCode: 'DIRECTORY_OPEN_FAILED',
          })
          throw error
        }
      },
      runtime: productGateway ?? service,
      adoptDraftTerminals: terminals.adoptDraft,
    }))
  }

  async stopSubscriptions(): Promise<void> {
    for (const stop of this.#subscriptions.splice(0))
      await stop()
  }

  destroyTray(): void {
    this.#tray?.destroy()
    this.#tray = null
  }
}
