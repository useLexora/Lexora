import type { LauncherOpenResult } from '../../../platform/service/serviceStartupFailure'
import type { ExtensionInspection } from '../../../shared/extensions/extensionAuthoring'
import type { RuntimeRpcPeerContract } from '../../../shared/runtime/rpcPeer'
import type { DesktopOpenIntent } from '../../../shared/service/localServiceProtocol'
import type { SpeechProvider } from '../../../shared/speech/speechApi'
import type { TerminalAgentHost } from '../../../shared/terminal/terminalAgent'
import type { LexoraConfig } from '../../shared/desktopApi'
import type { BrowserIntegration } from '../browser/BrowserIntegration'
import type { registerExtensionIpc } from '../extensions/registerExtensionIpc'
import type { ImagePreviewSessions } from '../images/registerImageSessionIpc'
import type { CredentialVault } from '../secrets/CredentialVault'
import type { DesktopEnvironment } from './typing'
import { join } from 'node:path'
import process from 'node:process'
import { isDeepStrictEqual } from 'node:util'
import { app, powerMonitor } from 'electron'
import { z } from 'zod'
import { currentPlatform } from '../../../platform/currentPlatform'
import { createBuddyNativeEnvironment, resolveBuddyProcessControl, resolveBuddyShellSandbox, resolveBuddyTerminal } from '../../../platform/native/nativeHost'
import shellSandbox from '../../../platform/native/shellSandbox.json'
import { checkSandboxEnvironment } from '../../../platform/process/sandboxDependencies'
import { setupWindowsSandbox } from '../../../platform/process/windowsSandbox'
import { resolveServiceResource } from '../../../platform/service/serviceResources'
import { launcherIntentSchema } from '../../../platform/service/serviceStartupFailure'
import { SshHostStore } from '../../../platform/ssh/sshHosts'
import { currentTarget } from '../../../platform/target'
import { resolveWindowsPowerShell } from '../../../platform/windows/powerShell'
import { automationNotifications } from '../../../shared/automation/automationApi'
import { browserPresentationSourceSchema, contextPanelRpc } from '../../../shared/context-panel/contextPanel'
import { extensionAgentInvocationSchema, extensionAgentRpc } from '../../../shared/extensions/extensionAgent'
import { extensionAgentResourceRequestSchema } from '../../../shared/extensions/extensionAgentResources'
import { extensionCapabilitiesRpc } from '../../../shared/extensions/extensionCapabilities'
import { extensionMcpLaunchRpc } from '../../../shared/extensions/extensionMcpLaunch'
import { extensionSkillsRpc } from '../../../shared/extensions/extensionSkills'
import { imageRpc } from '../../../shared/images/imagePreferences'
import { ocrRpc } from '../../../shared/images/ocrService'
import { networkPermissionGrantSchema, networkPermissionsRpc } from '../../../shared/permissions/networkPermissionsRpc'
import { BUDDY_BUILTIN_SKILLS } from '../../../shared/platform'
import { isLinux } from '../../../shared/platform/identifiers'
import { workspaceRuntimeChecksumDirectory } from '../../../shared/releases/workspaceRuntime'
import { runtimePreferencesRpc } from '../../../shared/runtime/runtimePreferences'
import { desktopOpenIntentSchema } from '../../../shared/service/localServiceProtocol'
import { HOST_SPEECH_MODELS } from '../../../shared/speech/speechApi'
import { terminalAgentRequestSchema, terminalAgentRpc } from '../../../shared/terminal/terminalAgent'
import { installAttachmentProtocol } from '../attachmentProtocol'
import { installAvatarProtocol } from '../avatarProtocol'
import { registerBrowserHostRpc } from '../browser/registerBrowserHostRpc'
import { initializeDesktopConfig } from '../config/initializeDesktopConfig'
import { LexoraConfigStore } from '../config/LexoraConfigStore'
import { ContextPanelHost } from '../context-panel/ContextPanelHost'
import { DesktopPerformanceMonitor } from '../diagnostics/DesktopPerformanceMonitor'
import { registerExtensionAuthoringRpc } from '../extensions/registerExtensionAuthoringRpc'
import { registerExtensionImageReadingRpc } from '../extensions/registerExtensionImageReadingRpc'
import { registerExtensionImageRpc } from '../extensions/registerExtensionImageRpc'
import { registerExtensionModelRpc } from '../extensions/registerExtensionModelRpc'
import { registerExtensionShellRpc } from '../extensions/registerExtensionShellRpc'
import { registerMessageChannelHostRpc } from '../extensions/registerMessageChannelHostRpc'
import { OcrService } from '../images/OcrService'
import { DesktopNetwork } from '../network/DesktopNetwork'
import { HostWebService } from '../network/HostWebService'
import { registerWebHostRpc } from '../network/registerWebHostRpc'
import { installRendererProtocol } from '../rendererProtocol'
import { createBuddyServiceEnvironment, resolveBuddySearchToolsDirectory } from '../runtime/buddyServiceEnvironment'
import { forkBuddyServiceProcess } from '../runtime/buddyServiceProcess'
import { BuddyServiceSupervisor } from '../runtime/BuddyServiceSupervisor'
import { RemoteServiceClient } from '../runtime/RemoteServiceClient'
import { DesktopSandboxLifecycle } from '../sandbox/DesktopSandboxLifecycle'
import { registerSandboxHostRpc } from '../sandbox/registerSandboxHostRpc'
import { verifySandboxInstallation } from '../sandbox/verifySandboxInstallation'
import { createCredentialVault } from '../secrets/CredentialVault'
import { registerCredentialHostRpc } from '../secrets/registerCredentialHostRpc'
import { withProfileWritesStopped } from '../storage/profileWrites'
import { SshPasswords } from './SshPasswords'

export class DesktopRuntimeHost {
  openDesktop: ((intent: DesktopOpenIntent, signal?: AbortSignal, foregroundLaunch?: boolean) => Promise<LauncherOpenResult>) | null = null
  terminalAgent: TerminalAgentHost | null = null
  readonly performance: DesktopPerformanceMonitor
  inspectExtension: ((id: string) => Promise<ExtensionInspection>) | null = null
  extensionAgent: ReturnType<typeof registerExtensionIpc>['agent'] | null = null
  extensionInference: ReturnType<typeof registerExtensionIpc>['inference'] | null = null
  extensionMessageChannels: ReturnType<typeof registerExtensionIpc>['messageChannels'] | null = null
  extensionShells: ReturnType<typeof registerExtensionIpc>['shells'] | null = null
  extensionSkills: ReturnType<typeof registerExtensionIpc>['skills'] | null = null
  extensionCapabilities: ReturnType<typeof registerExtensionIpc>['capabilities'] | null = null
  extensionStorage: Pick<ReturnType<typeof registerExtensionIpc>, 'withStoppedStorage'> | null = null
  readonly imagePreviews: ImagePreviewSessions = new Map()
  readonly contextPanel: ContextPanelHost
  readonly configStore: LexoraConfigStore
  readonly sandbox: DesktopSandboxLifecycle
  readonly #environment: DesktopEnvironment
  readonly #browser: BrowserIntegration
  #credentials: CredentialVault | null = null
  #config: LexoraConfig | null = null
  #service: Pick<BuddyServiceSupervisor, keyof BuddyServiceSupervisor> | null = null
  #network: DesktopNetwork | null = null
  #webHost: HostWebService | null = null
  #windowsPowerShell: string | undefined
  readonly #subscriptions: Array<() => void> = []
  #unbindPlatformHost?: () => void

  constructor(environment: DesktopEnvironment, browser: BrowserIntegration) {
    this.#environment = environment
    this.#browser = browser
    this.sandbox = new DesktopSandboxLifecycle(error => environment.events.publish({
      event: 'sandbox.cleanup_failed',
      level: 'warn',
      errorCode: error instanceof Error && error.message === 'SANDBOX_CLEANUP_TIMEOUT' ? 'SANDBOX_CLEANUP_TIMEOUT' : 'SANDBOX_CLEANUP_FAILED',
    }))
    this.performance = new DesktopPerformanceMonitor(() => ({ metrics: app.getAppMetrics(), proxy: this.network.activity }), environment.events.publish)
    this.configStore = new LexoraConfigStore({ configPath: environment.paths.configPath })
    const configDiagnostics = this.configStore.onDidChange(change => environment.events.publish({ event: `settings.${change.kind.replaceAll('-', '_')}`, component: 'desktop.settings', level: change.kind.endsWith('failed') ? 'warn' : 'info', revision: change.revision, operationId: change.operationId, count: change.groups.length }))
    this.#subscriptions.push(() => configDiagnostics.dispose())
    this.contextPanel = new ContextPanelHost(async (operation) => {
      await this.service.request(contextPanelRpc.recordOperation, operation)
    })
    const panelDiagnostics = this.contextPanel.onDidChange(change => environment.events.publish({ event: change.kind === 'record' ? `context_panel.record.${change.status}` : `context_panel.${change.state.open ? 'opened' : 'closed'}`, component: 'desktop.context_panel', level: change.kind === 'record' && change.status === 'failed' ? 'warn' : 'info', operationId: change.operationId, revision: change.revision }))
    this.#subscriptions.push(() => panelDiagnostics.dispose())
  }

  get config(): LexoraConfig | null {
    return this.#config
  }

  withStoppedStorage<T>(operation: () => Promise<T>): Promise<T> {
    const snapshot = () => withProfileWritesStopped(this.#environment.paths.lexoraHome, operation)
    return this.service.withStoppedStorage(() => this.extensionStorage ? this.extensionStorage.withStoppedStorage(snapshot) : snapshot())
  }

  get language(): LexoraConfig['desktop']['language'] {
    return this.#config?.desktop.language ?? 'zh-CN'
  }

  get network(): DesktopNetwork {
    if (!this.#network)
      throw new Error('Desktop network is not prepared')
    return this.#network
  }

  get windowsPowerShell(): string | undefined {
    return this.#windowsPowerShell
  }

  getSandboxStatus(): ReturnType<typeof checkSandboxEnvironment> {
    return this.sandbox.check(signal => checkSandboxEnvironment(this.#sandboxOptions(), signal))
  }

  async verifyInstallation(): Promise<void> {
    if (!this.#environment.isSmokeTest)
      throw new Error('Installation verification requires an isolated smoke launch')
    await verifySandboxInstallation({ ...this.#sandboxOptions(), buddyHome: this.#environment.paths.buddyHome })
  }

  setupSandbox(): ReturnType<typeof setupWindowsSandbox> {
    return this.sandbox.setup(() => setupWindowsSandbox(this.#sandboxExecutable()))
  }

  #sandboxExecutable(): string | undefined {
    return resolveBuddyShellSandbox({ appPath: app.getAppPath(), isPackaged: app.isPackaged, resourcesPath: process.resourcesPath })
  }

  #sandboxOptions() {
    return {
      searchDirectory: resolveBuddySearchToolsDirectory({ appPath: app.getAppPath(), isPackaged: app.isPackaged, resourcesPath: process.resourcesPath }),
      sandboxDirectory: isLinux(currentTarget.platform)
        ? join(app.isPackaged ? process.resourcesPath : app.getAppPath(), app.isPackaged ? shellSandbox.resource.to : `${shellSandbox.resource.from}/${currentTarget.id}`)
        : undefined,
      windowsSandbox: this.#sandboxExecutable(),
      receiptDirectory: join(this.#environment.paths.buddyHome, 'process-receipts'),
      windowsShell: this.#windowsPowerShell,
      processControl: resolveBuddyProcessControl({ appPath: app.getAppPath(), isPackaged: app.isPackaged, resourcesPath: process.resourcesPath }),
    }
  }

  get canRequestInstallationExit(): boolean {
    return this.#service?.state.status === 'ready' && !this.#service.lifecycleState.maintenance
  }

  get service(): Pick<BuddyServiceSupervisor, keyof BuddyServiceSupervisor> {
    if (!this.#service)
      throw new Error('Desktop Runtime is not prepared')
    return this.#service
  }

  async prepare(): Promise<LexoraConfig> {
    const environment = this.#environment
    const nativePaths = {
      appPath: app.getAppPath(),
      isPackaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
    }
    const credentials = createCredentialVault({ buddyHome: environment.paths.buddyHome, reportDiagnostic: environment.events.publish })
    await credentials.migrateWindowsProviders()
    this.#credentials = credentials
    this.sshPasswords = new SshPasswords(environment.paths.buddyHome, resolveBuddyTerminal(nativePaths), credentials)
    this.sshHosts = new SshHostStore(environment.paths.buddyHome, undefined, this.sshPasswords)
    this.#subscriptions.push(() => this.sshPasswords.clear())
    const config = await initializeDesktopConfig(this.configStore, {
      configPath: environment.paths.configPath,
      buddyHome: environment.paths.buddyHome,
      languages: app.getPreferredSystemLanguages(),
    })
    this.#config = config
    this.#network = new DesktopNetwork()
    const networkDiagnostics = this.#network.onDidChange(change => environment.events.publish({ event: `network.${change.kind}.${change.status}`, component: 'desktop.network', level: ['failed', 'degraded', 'unavailable'].includes(change.status) ? 'warn' : 'info', operationId: change.operationId, revision: change.revision, ...(change.failure ? { failure: change.failure, errorCode: 'NETWORK_START_FAILED' } : {}) }))
    this.#subscriptions.push(() => networkDiagnostics.dispose())
    await this.#network.start(config.proxy)
    this.ocr = new OcrService({
      preferences: async () => (await this.configStore.read()).desktop.images ?? {},
      save: async (ocrService) => { await this.configStore.updateImages(current => ({ ...current, ocrService })) },
      credentials,
      request: this.#network.request,
    })
    this.#webHost = new HostWebService({
      authenticateProxy: this.#network.authenticateProxy,
      assertAvailable: this.#network.assertAvailable,
      report: fact => environment.events.publish({
        event: `web.resource.${fact.kind}.${fact.phase.replaceAll('-', '_')}`,
        component: 'desktop.web',
        webResource: fact,
        level: fact.code ? 'warn' : 'info',
        requestId: fact.requestId,
        operationId: fact.operationId,
        durationMs: fact.durationMs,
        count: fact.phase === 'queued' ? fact.queued : fact.active,
        ...(fact.code ? { errorCode: fact.code } : {}),
      }),
    })
    this.#windowsPowerShell = currentPlatform.shell === 'powershell'
      ? await resolveWindowsPowerShell()
      : undefined
    const skillsRoot = resolveServiceResource(nativePaths, 'skills', 'service/resources/skills')
    const bindPeer = (peer: RuntimeRpcPeerContract) => {
      const sandbox = registerSandboxHostRpc(peer, {
        buddyHome: environment.paths.buddyHome,
        protectedRoots: environment.storage.protection.sandboxRoots,
        protectionScope: environment.storage.bootstrapRoot,
        proxyUrl: this.#network!.sandboxProxyUrl,
        ...this.#sandboxOptions(),
      }, this.sandbox.paused)
      sandbox.onDidChange(event => environment.events.publish({
        event: `sandbox.supervisor.${event.kind}`,
        level: event.kind === 'cleanup_failed' ? 'warn' : 'info',
        requestId: event.requestId,
        sandboxProcess: { phase: event.kind, pid: event.pid, exitCode: event.exitCode },
      }))
      const stopAuthoring = registerExtensionAuthoringRpc(peer, (id) => {
        if (!this.inspectExtension)
          throw new Error('EXTENSION_SERVICE_UNAVAILABLE')
        return this.inspectExtension(id)
      }, () => this.#config?.desktop.pluginAuthor ?? '')
      const unbindSandbox = this.sandbox.bind({
        get active() { return sandbox.active },
        pause: sandbox.pause,
        resume: sandbox.resume,
        prepare: () => {
          sandbox.prepare()
          peer.notify('host.sandbox.ready', {})
        },
        dispose: async () => {
          const results = await Promise.allSettled([sandbox.dispose(), stopAuthoring()])
          const failures = results.filter(result => result.status === 'rejected').map(result => result.reason)
          if (failures.length)
            throw new AggregateError(failures, 'RUNTIME_CLEANUP_FAILED')
        },
      })
      const disposers = [
        peer.onRequest('host.openDesktop', (raw, signal) => {
          if (!this.openDesktop)
            throw new Error('DESKTOP_UNAVAILABLE')
          if (launcherIntentSchema.safeParse(raw).success)
            return this.openDesktop({ kind: 'tasks' }, signal, true)
          return this.openDesktop(desktopOpenIntentSchema.parse(raw), signal)
        }),
        peer.onRequest(imageRpc.preferences, async () => (await this.configStore.read()).desktop.images ?? {}),
        peer.onRequest(ocrRpc.read, (raw, signal) => this.ocr.read(raw, signal ?? new AbortController().signal)),
        peer.onRequest(HOST_SPEECH_MODELS, () => this.speechModels?.() ?? []),
        registerExtensionImageReadingRpc(peer, () => this.extensionInference),
        registerExtensionImageRpc(peer, () => this.extensionInference),
        registerExtensionModelRpc(peer, () => this.extensionInference, environment.events.publish),
        registerExtensionShellRpc(peer, () => this.extensionShells),
        registerMessageChannelHostRpc(peer, () => this.extensionMessageChannels),
        peer.onRequest(extensionAgentRpc.list, () => this.extensionAgent?.list() ?? []),
        peer.onRequest(extensionAgentRpc.releaseRun, (input) => {
          const { runId } = z.object({ runId: z.string().min(1).max(256) }).strict().parse(input)
          this.extensionAgent?.releaseRun(runId)
          return {}
        }),
        peer.onRequest(extensionSkillsRpc.list, () => this.extensionSkills?.list() ?? []),
        peer.onRequest(extensionAgentRpc.resource, (input, signal) => {
          if (!this.extensionAgent)
            throw new Error('EXTENSION_AGENT_UNAVAILABLE')
          return this.extensionAgent.readResource(extensionAgentResourceRequestSchema.parse(input), signal ?? new AbortController().signal)
        }),
        // Unlike skills, an empty answer here would read as "everything was uninstalled", so an unready service must fail instead.
        peer.onRequest(extensionCapabilitiesRpc.list, () => {
          if (!this.extensionCapabilities)
            throw new Error('EXTENSION_SERVICE_UNAVAILABLE')
          return this.extensionCapabilities.list()
        }),
        peer.onRequest(extensionMcpLaunchRpc.method, (input) => {
          if (!this.extensionCapabilities)
            throw new Error('EXTENSION_SERVICE_UNAVAILABLE')
          return this.extensionCapabilities.prepareMcpLaunch(extensionMcpLaunchRpc.input.parse(input))
        }),
        peer.onRequest(extensionAgentRpc.invoke, (input, signal) => {
          if (!this.extensionAgent)
            throw new Error('EXTENSION_AGENT_UNAVAILABLE')
          return this.extensionAgent.invoke(extensionAgentInvocationSchema.parse(input), signal ?? new AbortController().signal)
        }),
        peer.onRequest(runtimePreferencesRpc.get, () => this.#config!.runtime),
        peer.onRequest(runtimePreferencesRpc.getDownloadSettings, () => this.#config!.downloads),
        peer.onRequest(runtimePreferencesRpc.getDefaultPermissionMode, async () => (await this.configStore.read()).desktop.chat.permissionMode),
        peer.onRequest(runtimePreferencesRpc.getFollowUpBehavior, async () => (await this.configStore.read()).desktop.chat.followUpBehavior),
        peer.onRequest(networkPermissionsRpc.get, async () => (await this.configStore.read()).browser.networkPermissions),
        peer.onRequest(networkPermissionsRpc.allow, async (params, signal) => {
          const input = networkPermissionGrantSchema.parse(params)
          await this.configStore.allowNetworkPermission(input.host, input.operation, () => signal?.throwIfAborted())
          return {}
        }),
        peer.onRequest(terminalAgentRpc, (params, signal) => this.terminalAgent?.(terminalAgentRequestSchema.parse(params), signal) ?? { error: 'TERMINAL_DESKTOP_UNAVAILABLE' }),
        peer.onRequest(contextPanelRpc.presentBrowser, (params) => {
          const { buddyId, turn, lookupOnly, ...source } = browserPresentationSourceSchema.parse(params)
          const host = this.#browser.host
          if (!host)
            throw new Error('BROWSER_HOST_UNAVAILABLE')
          const owner = { runId: source.runId, buddyId, ...(turn && { turn }), ...(source.tabId && { tabId: source.tabId }) }
          const state = lookupOnly
            ? host.findAgentSession(source.conversationId, owner)
            : host.ensureAgentSession(source.conversationId, owner)
          if (!state)
            throw new Error('BROWSER_TAB_GONE')
          const manualSessionId = host.getGuestDescriptor(state.sessionId).owner ? undefined : state.sessionId
          if (!manualSessionId)
            host.revealAgentPage(state)
          return this.contextPanel.execute({ action: 'open', target: { kind: 'browser', source, ...(manualSessionId && { manualSessionId }) } }, 'harness')
        }),
        registerWebHostRpc(peer, this.#webHost!),
        registerBrowserHostRpc(peer, {
          createAdapterLease: (input, signal) => this.#browser.createAdapterLease(input, signal),
          getHost: () => this.#browser.host,
        }),
        registerCredentialHostRpc(peer, credentials),
        this.sshPasswords.register(peer),
      ]
      return () => {
        unbindSandbox()
        this.extensionAgent?.releaseAllRuns()
        disposers.forEach(dispose => dispose())
      }
    }
    const supervisorOptions = {
      onDiagnostic: (event: Parameters<NonNullable<ConstructorParameters<typeof BuddyServiceSupervisor>[0]['onDiagnostic']>>[0]) => {
        environment.diagnostics.record({ ...event, scope: 'local-service' })
      },
      bindPeer,
      diagnosticOutput: environment.diagnostics.createWritable('local-service', { event: 'runtime.supervisor', level: 'error' }),
      spawnService: (onFatalError, sourceId) => forkBuddyServiceProcess({
        env: {
          ...createBuddyServiceEnvironment(process.env, environment.paths.buddyHome, process.platform, this.#network!.proxyUrl, environment.storage.protection),
          ...createBuddyNativeEnvironment(nativePaths),
          ...(this.#windowsPowerShell ? { PI_POWERSHELL_PATH: this.#windowsPowerShell } : {}),
          PI_TOOLS_DIR: resolveBuddySearchToolsDirectory(nativePaths),
          ...(!app.isPackaged ? { LEXORA_DEV_WORKSPACE_RUNTIME_DIR: join(app.getAppPath(), workspaceRuntimeChecksumDirectory) } : {}),
          LEXORA_BUDDY_SKILLS_DIRS: JSON.stringify(BUDDY_BUILTIN_SKILLS.map(name => join(skillsRoot, name))),
        },
        onFatalError,
        captureStderr: output => environment.diagnostics.captureOutput('local-service', output, sourceId),
      }),
    } satisfies ConstructorParameters<typeof BuddyServiceSupervisor>[0]
    if (environment.platformHost) {
      this.#unbindPlatformHost = bindPeer(environment.platformHost.peer)
      this.#service = new RemoteServiceClient(environment.platformHost.bootstrap, environment.platformHost.peer, {
        reportDesktop: environment.events.publish,
        recordCore: supervisorOptions.onDiagnostic,
      })
    }
    else {
      this.#service = new BuddyServiceSupervisor(supervisorOptions)
    }
    this.#subscriptions.push(environment.startup.bindRuntime(this.#service))
    return config
  }

  async applyConfig(config: LexoraConfig): Promise<void> {
    await this.#network?.apply(config.proxy)
    const previousLaunchAtLogin = this.#config?.desktop.launchAtLogin
    const previous = this.#config?.runtime
    this.#config = config
    if (!isDeepStrictEqual(previous, config.runtime))
      this.#service?.notify(runtimePreferencesRpc.changed, config.runtime)
    if (app.isPackaged && this.#environment.paths.profile === 'stable' && previousLaunchAtLogin !== undefined && previousLaunchAtLogin !== config.desktop.launchAtLogin)
      await this.#environment.setAutostart(config.desktop.launchAtLogin)
  }

  start(): void {
    const service = this.service
    const wakeOnResume = () => {
      this.#environment.events.publish({ event: 'system.resumed', level: 'info' })
      service.notify(automationNotifications.wake.method, { reason: 'resume' })
    }
    const wakeOnUnlock = () => {
      this.#environment.events.publish({ event: 'system.unlocked', level: 'info' })
      service.notify(automationNotifications.wake.method, { reason: 'unlock-screen' })
    }
    const onSuspend = () => this.#environment.events.publish({ event: 'system.suspended', level: 'info' })
    powerMonitor.on('suspend', onSuspend)
    powerMonitor.on('resume', wakeOnResume)
    powerMonitor.on('unlock-screen', wakeOnUnlock)
    this.#subscriptions.push(() => {
      powerMonitor.off('suspend', onSuspend)
      powerMonitor.off('resume', wakeOnResume)
      powerMonitor.off('unlock-screen', wakeOnUnlock)
    })
    service.start()
    this.performance.start()
    this.#subscriptions.push(installAttachmentProtocol(service, this.imagePreviews, this.sshHosts), installAvatarProtocol(service))
    this.#subscriptions.push(installRendererProtocol())
  }

  ocr!: OcrService
  sshHosts!: SshHostStore
  sshPasswords!: SshPasswords

  speechModels: (() => Promise<SpeechProvider[]>) | undefined

  readProviderCredential(providerId: string): Promise<unknown> {
    if (!this.#credentials)
      throw new Error('Desktop credential vault is not prepared')
    return this.#credentials.read('providers', providerId)
  }

  readWebCredential(): Promise<unknown> {
    if (!this.#credentials)
      throw new Error('Desktop credential vault is not prepared')
    return this.#credentials.read('web', 'tavily')
  }

  async publishHostReady(): Promise<void> {
    const host = this.#environment.platformHost
    if (!host)
      return
    await host.peer.request('host.ready', {
      hostInstanceId: host.bootstrap.hostInstanceId,
      launchId: this.#environment.diagnostics.launchId,
      ...(this.#windowsPowerShell ? { windowsPowerShell: this.#windowsPowerShell } : {}),
      preferences: this.#config!.runtime,
      display: true,
      proxy: { httpProxy: this.network.proxyUrl, httpsProxy: this.network.proxyUrl, noProxy: '' },
    }, 120000)
  }

  async stop(): Promise<void> {
    this.sandbox.beginStop()
    this.performance.stop()
    const failures: unknown[] = []
    for (const cleanup of [
      () => this.contextPanel.dispose(),
      () => this.configStore.dispose(),
      () => this.#service instanceof RemoteServiceClient ? this.#service.disconnect() : this.#service?.stop(),
      () => this.#unbindPlatformHost?.(),
      () => this.sandbox.waitForCleanup(),
      () => this.#webHost?.dispose(),
      () => this.#network?.stop(),
      ...this.#subscriptions.splice(0),
    ]) {
      try {
        await cleanup()
      }
      catch (error) {
        failures.push(error)
      }
    }
    if (failures.length)
      throw new AggregateError(failures, 'Desktop runtime cleanup failed')
  }
}
