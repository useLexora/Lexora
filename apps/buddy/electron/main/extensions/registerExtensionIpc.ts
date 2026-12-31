import type { BrowserWindow, IpcMainEvent } from 'electron'
import type { ExtensionInferencePorts } from '../../../platform/extensions/ExtensionInference'
import type { ExtensionLaunchLocation } from '../../../platform/extensions/extensionLaunchDirectory'
import type { ExtensionServicePorts } from '../../../platform/extensions/ExtensionService'
import type { ExtensionDocumentPorts } from '../../../platform/extensions/ExtensionWorkingCopyStore'
import type { InferenceInvocation } from '../../../platform/extensions/NativeInferenceProcess'
import type { FileIconThemeService } from '../../../platform/icons/FileIconThemeService'
import type { SpeechBackend } from '../../../platform/speech/SpeechBackend'
import type { ThemeService } from '../../../platform/themes/ThemeService'
import type { ConversationCleanup } from '../../../shared/conversation/conversationCleanupApi'
import type { ApplicationDiagnosticReporter } from '../../../shared/diagnostics/applicationDiagnostic'
import type { ExtensionTaskAction, ExtensionTaskActionInput, ExtensionTaskActionResult } from '../../../shared/extensions/extensionActionApi'
import type { ExtensionAgentCatalog, ExtensionAgentDescriptor, ExtensionAgentInvocation } from '../../../shared/extensions/extensionAgent'
import type { ExtensionReview, ExtensionReviewResult, ExtensionWorkbenchEvent, ExtensionWorkbenchResult } from '../../../shared/extensions/extensionApi'
import type { ExtensionInspection } from '../../../shared/extensions/extensionAuthoring'
import type { ExtensionCapabilityDescriptor, ExtensionCapabilityImpact } from '../../../shared/extensions/extensionCapabilities'
import type { ExtensionConditionRuntime } from '../../../shared/extensions/extensionConditionContext'
import type { TaskFileTarget } from '../../../shared/files/taskFileApi'
import type { MessageChannelHost as MessageChannelHostPort } from '../../../shared/messageChannels/messageChannelApi'
import type { SpaceFileTarget } from '../../../shared/spaces/spaceFileApi'
import type { JsonValue } from '../../../shared/workbench/workbenchState'
import type { DesktopNotificationService } from '../DesktopNotificationService'
import type { DesktopNetwork } from '../network/DesktopNetwork'
import { join } from 'node:path'
import process from 'node:process'
import { app, dialog, ipcMain, powerMonitor, session, shell } from 'electron'
import inferenceBootstrap from 'virtual:extension-runtime/inference'
import { z } from 'zod'
import { createExtensionTaskCleanup } from '../../../platform/extensions/createExtensionTaskCleanup'
import { ExtensionInferenceCredentials } from '../../../platform/extensions/ExtensionInferenceCredentials'
import { ExtensionPackageStore } from '../../../platform/extensions/ExtensionPackageStore'
import { ExtensionService } from '../../../platform/extensions/ExtensionService'
import { observeExtensionDiagnostics } from '../../../platform/extensions/observeExtensionDiagnostics'
import { resolveBuddyProcessControl } from '../../../platform/native/nativeHost'
import shellSandbox from '../../../platform/native/shellSandbox.json'
import { currentTarget } from '../../../platform/target'
import { seedBundledThemes } from '../../../platform/themes/bundledThemes'
import { safeDiagnosticReporter } from '../../../shared/diagnostics/applicationDiagnostic'
import { EXTENSION_IPC, extensionError, extensionManagementSchema } from '../../../shared/extensions/extensionApi'
import { ExtensionCompatibilityError } from '../../../shared/extensions/extensionCompatibility'
import { extensionDisplay } from '../../../shared/extensions/extensionDisplay'
import { extensionReferenceCaptureSchema } from '../../../shared/extensions/extensionReferences'
import { bindExtensionViewNavigation } from '../contentWindows'
import { assertTrustedSender } from '../ipc'
import { MessageChannelHost } from '../messageChannels/MessageChannelHost'
import { createMessageChannelTransport } from '../messageChannels/MessageChannelTransport'
import { createCredentialVault } from '../secrets/CredentialVault'
import { compileExtension } from './compileExtension'
import { createExtensionSpeechBackend } from './createExtensionSpeechBackend'
import { createExtensionClipboard } from './ExtensionClipboard'
import { processExtensionPackageInBackground } from './ExtensionPackageWorker'
import { ExtensionProtocol } from './ExtensionProtocol'
import { createExtensionPickers } from './ExtensionViewWindow'
import { createInferenceHardwareProvider } from './inferenceHardware'
import { SandboxedExtensionHost } from './SandboxedExtensionHost'

export function registerExtensionIpc(options: {
  documents: ExtensionDocumentPorts
  workspaceProgram: NonNullable<ExtensionServicePorts['workspaceProgram']>
  readLegacyGitExecutable: () => Promise<string | undefined>
  conversationCleanup?: ConversationCleanup
  inferenceAdmission: ExtensionInferencePorts['admit']
  inferenceRequest: ExtensionInferencePorts['request']
  network: Pick<DesktopNetwork, 'request'>
  home: string
  launchLocation: ExtensionLaunchLocation
  themes: ThemeService
  fileIcons: FileIconThemeService
  version: string
  getWindow: () => BrowserWindow | null
  readResource: (target: SpaceFileTarget, signal: AbortSignal, request?: Request) => Promise<Response>
  readArtifactResource?: (artifactId: string, signal: AbortSignal, request?: Request) => Promise<{ name: string, response: Response }>
  readTaskFileResource?: (target: TaskFileTarget, signal: AbortSignal, request?: Request) => Promise<{ name: string, response: Response }>
  readText: (target: SpaceFileTarget, signal: AbortSignal) => Promise<string>
  get: (url: string, init: { signal: AbortSignal }) => Promise<Response>
  getDownloadSettings?: () => import('../../../shared/network/downloadSettings').DownloadSettings | undefined
  developmentDirectory?: string
  getLanguage: () => string
  showExtensionNotification: DesktopNotificationService['showExtension']
  taskActions: () => Promise<ExtensionTaskAction[]>
  invokeTaskAction: (input: ExtensionTaskActionInput) => Promise<ExtensionTaskActionResult>
  modelsChanged?: () => void
  shellsChanged?: () => void
  skillsChanged?: () => void
  capabilitiesChanged?: () => void
  capabilityImpact?: (extensionId: string) => Promise<ExtensionCapabilityImpact>
  mcp?: ExtensionServicePorts['mcp']
  syncCapabilities?: (descriptors: ExtensionCapabilityDescriptor[], clearExtensionId?: string) => Promise<void>
  agentChanged?: (catalog: ExtensionAgentCatalog) => void
  record?: ApplicationDiagnosticReporter
  conditionRuntime?: (input: { models: boolean, task: boolean, taskId: string | null, runId: string | null }, signal: AbortSignal) => Promise<ExtensionConditionRuntime>
  agentRequest?: (input: { invocationId: string, method: string, params: JsonValue }, signal: AbortSignal) => Promise<JsonValue>
}): { detachDesktop: () => Promise<void>, messageChannels: MessageChannelHostPort, speech?: SpeechBackend, shells: { list: ExtensionService['shellContributions'] }, skills: { list: ExtensionService['skillContributions'] }, capabilities: { list: ExtensionService['capabilityContributions'], prepareMcpLaunch: ExtensionService['prepareMcpLaunch'] }, inference: { imageReaders: ExtensionService['inferenceImageReaders'], imageModels: ExtensionService['inferenceImageModels'], models: ExtensionService['inferenceModels'], list: ExtensionService['inferenceContributions'], prepare: ExtensionService['prepareInference'], invoke: (extensionId: string, revision: string, input: InferenceInvocation) => Promise<void>, reset: () => Promise<void> }, withStoppedStorage: ExtensionService['withStoppedStorage'], themesReady: Promise<void>, conditions: ExtensionService['conditions'], dispose: () => Promise<void>, reviewPackage: (path: string) => Promise<void>, inspect: (id: string) => Promise<ExtensionInspection>, agent: { releaseAllRuns: ExtensionService['releaseAllRuns'], releaseRun: ExtensionService['releaseRun'], readResource: ExtensionService['readAgentResource'], list: () => Promise<ExtensionAgentDescriptor[]>, invoke: (input: ExtensionAgentInvocation, signal: AbortSignal) => Promise<JsonValue> } } {
  const store = new ExtensionPackageStore(join(options.home, 'extensions'), options.version, processExtensionPackageInBackground, options.readLegacyGitExecutable)
  async function reviewResult(operation: () => Promise<ExtensionReview>): Promise<ExtensionReviewResult> {
    try {
      return await operation()
    }
    catch (error) {
      if (error instanceof ExtensionCompatibilityError)
        return error.review
      throw error
    }
  }
  const protocol = new ExtensionProtocol(store)
  const stopProtocol = protocol.install(session.defaultSession, 'view')
  const hosts = new Set<SandboxedExtensionHost>()
  const replies = new Map<string, { kind: ExtensionWorkbenchEvent['kind'], finish: (result: ExtensionWorkbenchResult) => void }>()
  const bound = new Map<BrowserWindow, { unbindNavigation: () => void, hide: () => void, reset: () => void, navigate: (event: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>) => void }>()
  let desktopOwner: BrowserWindow | null = null
  const getDesktopOwner = () => desktopOwner === options.getWindow() ? desktopOwner : null
  let initializing = true
  const vault = createCredentialVault({ buddyHome: options.home, reportDiagnostic: options.record })
  const credentials = new ExtensionInferenceCredentials({
    read: id => vault.read('extensions', id),
    write: (id, value) => vault.write('extensions', id, value),
    delete: id => vault.delete('extensions', id),
  })
  const guardNavigation = (event: Electron.Event<Electron.WebContentsWillFrameNavigateEventParams>) => {
    if (!event.isMainFrame && !protocol.validViewUrl(event.url))
      event.preventDefault()
  }
  const speechListeners = new Set<() => void>()
  const service = new ExtensionService(store, {
    desktopAvailable: () => false,
    documents: options.documents,
    workspaceProgram: options.workspaceProgram,
    clipboard: createExtensionClipboard(getDesktopOwner),
    ...createExtensionPickers(getDesktopOwner),
    taskCleanup: options.conversationCleanup ? createExtensionTaskCleanup(options.conversationCleanup) : undefined,
    shellsChanged: options.shellsChanged,
    skillsChanged: options.skillsChanged,
    capabilitiesChanged: options.capabilitiesChanged,
    mcp: options.mcp,
    syncCapabilities: async (descriptors, clearExtensionId) => {
      if (!initializing)
        await options.syncCapabilities?.(descriptors, clearExtensionId)
    },
    inference: {
      ...options.launchLocation,
      hardware: createInferenceHardwareProvider({ getGPUInfo: () => app.getGPUInfo('basic'), getSystemMemoryInfo: () => process.getSystemMemoryInfo() }),
      bootstrap: inferenceBootstrap,
      executable: process.execPath,
      supervisor: resolveBuddyProcessControl({ appPath: app.getAppPath(), isPackaged: app.isPackaged, resourcesPath: process.resourcesPath }),
      sandbox: process.platform === 'linux' ? join(app.isPackaged ? process.resourcesPath : app.getAppPath(), app.isPackaged ? shellSandbox.resource.to : `${shellSandbox.resource.from}/${currentTarget.id}`, 'bwrap') : undefined,
      admit: options.inferenceAdmission,
      request: options.inferenceRequest,
      record: options.record,
      credentials,
    },
    themes: options.themes,
    createHost: (pkg, broker, failed) => {
      const host = new SandboxedExtensionHost(pkg, protocol, broker, failed)
      hosts.add(host)
      return { call: host.call.bind(host), devtools: host.devtools.bind(host), dispose: async () => {
        await host.dispose()
        hosts.delete(host)
      } }
    },
    createView: (pkg, readSelected) => protocol.register(pkg, 'view', readSelected),
    readText: options.readText,
    readResource: options.readResource,
    readArtifactResource: options.readArtifactResource,
    readTaskFileResource: options.readTaskFileResource,
    openExternal: url => shell.openExternal(url),
    agentRequest: options.agentRequest,
    conditionRuntime: options.conditionRuntime,
    get: options.get,
    getDownloadSettings: options.getDownloadSettings,
    getLanguage: options.getLanguage,
    compile: compileExtension,
    notify: (id, notification, signal) => {
      const record = store.installed[id]
      if (!record?.enabled || !record.current.manifest.permissions.notifications)
        return false
      const { revision, manifest } = record.current
      const { name } = extensionDisplay(manifest, options.getLanguage())
      return options.showExtensionNotification({ title: `${name} · ${notification.title}`, body: notification.body }, signal, () => {
        const current = store.installed[id]
        return !!current?.enabled && current.current.revision === revision && !!current.current.manifest.permissions.notifications
      })
    },
    workbench: (event: ExtensionWorkbenchEvent, signal: AbortSignal) => new Promise((resolve) => {
      const current = window()
      if (!current || current.isDestroyed() || signal.aborted || replies.size >= 64) {
        resolve(null)
        return
      }
      let settled = false
      const cancel = () => {
        if (!current.isDestroyed())
          current.webContents.send(EXTENSION_IPC.workbench, { kind: 'cancel', requestId: event.requestId } satisfies ExtensionWorkbenchEvent)
        finish(null)
      }
      const timer = event.kind === 'reference' || event.kind === 'reference-commit' ? undefined : setTimeout(cancel, 10000)
      function finish(value: ExtensionWorkbenchResult) {
        if (settled)
          return
        settled = true
        clearTimeout(timer)
        signal.removeEventListener('abort', cancel)
        replies.delete(event.requestId)
        resolve(value)
      }
      replies.set(event.requestId, { kind: event.kind, finish })
      signal.addEventListener('abort', cancel, { once: true })
      current.webContents.send(EXTENSION_IPC.workbench, event)
    }),
  })
  const refreshThemes = async () => {
    const packages = Object.values(store.installed).filter(record => record.enabled).map(record => ({ package: record.current, root: store.packageRoot(record.current) }))
    await Promise.all([
      options.themes.refresh(packages.filter(item => item.package.manifest.contributes.themes.length)),
      options.fileIcons.refresh(packages.filter(item => item.package.manifest.contributes.iconThemes.length)),
    ])
  }
  const subscriptions = [
    service.onDidChange((change) => {
      if (change.kind === 'package' || change.kind === 'enabled')
        return refreshThemes()
    }),
    options.themes.onDidChange(snapshot => service.notifyThemeChanged(snapshot.revision)),
    service.onDidChange((change) => {
      const current = window()
      if (current && !current.isDestroyed())
        current.webContents.send(change.kind === 'installation-progress' ? EXTENSION_IPC.installationsChanged : EXTENSION_IPC.changed)
      if (change.kind !== 'installation-progress') {
        for (const listener of speechListeners) listener()
      }
    }),
    service.onDidChange((change) => {
      if (['inference-models', 'package', 'enabled', 'resources-revoked', 'configuration'].includes(change.kind) || (change.kind === 'host' && change.status === 'failed'))
        options.modelsChanged?.()
      if (change.kind === 'contributions' && !change.initial)
        options.agentChanged?.(change.descriptors.map(({ id, revision, configurationRevision }) => ({ id, revision, configurationRevision })))
    }),
    observeExtensionDiagnostics(service, event => options.record?.(event)),
  ]
  let messageChannels: MessageChannelHost
  const resetHosts = (owner: BrowserWindow) => {
    if (desktopOwner !== owner)
      return
    desktopOwner = null
    messageChannels.detachDesktop()
    options.themes.releaseOwner('desktop')
    void service.detachDesktop().catch(() => {})
  }
  function window(): BrowserWindow | null {
    const current = options.getWindow()
    if (current && !current.isDestroyed() && !bound.has(current)) {
      const reset = () => resetHosts(current)
      const navigate = (event: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>) => {
        if (event.isMainFrame && !event.isSameDocument)
          reset()
      }
      const hide = () => {
        // Channel setup uses local IPC and does not require an extension view owner.
        if (options.getWindow() === current)
          messageChannels.detachDesktop()
        if (desktopOwner === current)
          service.cancelUnconfirmedTaskCleanup()
      }
      const unbindNavigation = bindExtensionViewNavigation(current, url => getDesktopOwner() === current && protocol.validViewUrl(url))
      bound.set(current, { unbindNavigation, hide, reset, navigate })
      current.on('hide', hide)
      const contents = current.webContents
      contents.on('will-frame-navigate', guardNavigation)
      contents.on('did-start-navigation', navigate)
      contents.on('render-process-gone', reset)
      contents.once('destroyed', () => {
        unbindNavigation()
        bound.delete(current)
        if (desktopOwner === current) {
          for (const reply of replies.values()) reply.finish(null)
          reset()
        }
      })
    }
    return current
  }
  const themesReady = (async () => {
    await store.load()
    await seedBundledThemes(store)
    await refreshThemes()
  })()
  const prepared = themesReady.then(async () => {
    await service.initialize()
    if (options.developmentDirectory) {
      const review = await service.review(options.developmentDirectory, true)
      await service.install(review.token)
      if (review.currentVersion)
        await service.applyUpdate(review.manifest.id)
      else
        await service.restart(review.manifest.id)
    }
    initializing = false
    options.capabilitiesChanged?.()
  })
  messageChannels = new MessageChannelHost({
    home: options.home,
    vault,
    extensions: service,
    prepared,
    transport: createMessageChannelTransport(options.network),
    getLanguage: options.getLanguage,
    isDesktopVisible: () => {
      const current = window()
      return !!current && !current.isDestroyed() && current.isVisible()
    },
  })
  const record = safeDiagnosticReporter(options.record)
  void prepared.catch(error => record({ component: 'desktop.extensions', level: 'warn', event: 'extensions.initialize.failed', errorCode: extensionError(error) }))
  const suspend = () => service.scheduler.suspend()
  const resume = () => {
    void prepared.then(() => service.scheduler.resume()).catch(() => {})
  }
  powerMonitor.on('suspend', suspend)
  powerMonitor.on('resume', resume)
  ipcMain.handle(EXTENSION_IPC.request, async (event, raw: unknown) => {
    const current = window()
    assertTrustedSender(event, current)
    desktopOwner = current
    service.attachDesktop()
    try {
      const input = extensionManagementSchema.parse(raw)
      await prepared
      await service.initialize()
      switch (input.action) {
        case 'taskActions': return await options.taskActions()
        case 'invokeTaskAction': return await options.invokeTaskAction(input.input)
        case 'list': return await service.list()
        case 'fileOpeners': return await service.fileOpeners()
        case 'setFileOpener': return await service.setFileOpener(input.choice)
        case 'prepareFileOpening': return await service.prepareFileOpening(input.input)
        case 'prepareReferenceOpening': return await service.prepareReferenceOpening(input.input)
        case 'unavailable': return store.unavailable
        case 'detectShells': return await service.detectShells(input.id)
        case 'detectProgramExecutable': return await service.detectProgramExecutable(input.id, input.program)
        case 'selectProgramExecutable': return await service.selectProgramExecutable(input.id, input.program)
        case 'selectShellExecutable': return await service.selectShellExecutable(input.id, input.candidate)
        case 'configuration': return await service.configuration(input.id)
        case 'configurationSnapshot': return await service.configurationSnapshot(input.id)
        case 'settingConditions': return await service.conditions.settings(input.id, input.items, input.form)
        case 'configure': return await service.configure(input.id, input.patch)
        case 'installations': return service.installations.list()
        case 'catalog': return service.catalog.list(input.refresh)
        case 'reviewCatalog': return reviewResult(() => service.reviewCatalog(input.id, input.version))
        case 'cancelInstallation': return service.installations.cancel(input.id)
        case 'selectPackage': {
          const owner = window()
          if (!owner)
            throw new Error('EXTENSION_WINDOW_UNAVAILABLE')
          const result = await dialog.showOpenDialog(owner, { properties: input.development ? ['openDirectory'] : ['openFile'], ...(input.development ? {} : { filters: [{ name: 'Lexora Extension', extensions: ['lexora-extension', 'zip'] }] }) })
          return result.canceled || !result.filePaths[0] ? null : await reviewResult(() => service.review(result.filePaths[0]!, input.development))
        }
        case 'install': return await service.install(input.token, input.choices, input.acceptUnverified)
        case 'cancelInstall': return service.cancelInstall(input.token)
        case 'enable': return await service.enable(input.id, input.enabled)
        case 'restart': return await service.restart(input.id)
        case 'applyUpdate': return await service.applyUpdate(input.id)
        case 'uninstall': return await service.uninstall(input.id, input.clearData)
        case 'capabilityImpact': {
          if (!options.capabilityImpact)
            throw new Error('EXTENSION_SERVICE_UNAVAILABLE')
          return await options.capabilityImpact(input.id)
        }
        case 'devtools': return await service.devtools(input.id)
        case 'revokeResources': return await service.revokeResources(input.id)
        case 'execute': return await service.execute(input.id, input.command, input.resource)
        case 'executeMenu': {
          const owner = window()
          const userInitiated = !!owner && !owner.isDestroyed() && owner.isVisible() && !owner.isMinimized() && owner.isFocused() && event.senderFrame === owner.webContents.mainFrame && owner.webContents.focusedFrame === owner.webContents.mainFrame
          return await service.executeMenu(input.id, input.menu, input.invocation, userInitiated)
        }
        case 'executeSlash': return await service.executeSlash(input.id, input.command, input.arguments, input.instanceId)
        case 'updatePanes': return service.updatePanes(input.panes)
        case 'endInteraction': return service.endInteraction(input.id)
        case 'openView': return await service.openView(input.view)
        case 'closeView': return service.closeView(input.viewId, input.generation, input.token)
        case 'viewRequest': return await service.viewRequest(input.viewId, input.generation, input.token, input.method, input.params)
      }
    }
    catch (error) {
      throw new Error(extensionError(error))
    }
  })
  const onWorkbenchReply = (event: IpcMainEvent, raw: unknown) => {
    const current = window()
    if (!current || current.isDestroyed() || event.sender !== current.webContents || event.senderFrame !== current.webContents.mainFrame)
      return
    const input = z.object({ requestId: z.string().uuid(), result: z.unknown() }).strict().safeParse(raw)
    if (!input.success)
      return
    const reply = replies.get(input.data.requestId)
    if (!reply)
      return
    const result = (reply.kind === 'reference-capture' ? extensionReferenceCaptureSchema : z.string().uuid()).nullable().safeParse(input.data.result)
    if (result.success)
      reply.finish(result.data)
  }
  ipcMain.on(EXTENSION_IPC.workbenchReply, onWorkbenchReply)
  ipcMain.handle(EXTENSION_IPC.hostRequest, async (event, method: unknown, params: unknown) => {
    const host = [...hosts].find(host => host.owns(event))
    try {
      if (!host)
        throw new Error('EXTENSION_HOST_STOPPED')
      return { ok: true, value: await host.request(method, params) }
    }
    catch (error) {
      return { ok: false, value: extensionError(error) }
    }
  })
  const onHostReply = (event: IpcMainEvent, raw: unknown) => [...hosts].find(host => host.owns(event))?.reply(raw)
  ipcMain.on(EXTENSION_IPC.hostReply, onHostReply)
  const dispose = async () => {
    powerMonitor.off('suspend', suspend)
    powerMonitor.off('resume', resume)
    try {
      await messageChannels.dispose()
      await service.dispose()
    }
    finally {
      for (const subscription of subscriptions) subscription.dispose()
      for (const reply of replies.values()) reply.finish(null)
      for (const [current, binding] of bound) {
        binding.unbindNavigation()
        if (current.isDestroyed())
          continue
        current.off('hide', binding.hide)
        current.webContents.off('will-frame-navigate', guardNavigation)
        current.webContents.off('did-start-navigation', binding.navigate)
        current.webContents.off('render-process-gone', binding.reset)
      }
      stopProtocol()
      ipcMain.removeHandler(EXTENSION_IPC.request)
      ipcMain.removeHandler(EXTENSION_IPC.hostRequest)
      ipcMain.off(EXTENSION_IPC.hostReply, onHostReply)
      ipcMain.off(EXTENSION_IPC.workbenchReply, onWorkbenchReply)
    }
  }
  subscriptions.push(service.conditions.onDidInvalidate((event) => {
    const owner = window()
    if (owner && !owner.isDestroyed())
      owner.webContents.send(EXTENSION_IPC.conditionsChanged, event)
  }))
  return {
    messageChannels,
    async detachDesktop() {
      desktopOwner = null
      messageChannels.detachDesktop()
      options.themes.releaseOwner('desktop')
      await service.detachDesktop()
    },
    skills: { list: async () => {
      await prepared
      return service.skillContributions()
    } },
    capabilities: {
      list: async () => {
        await prepared
        return service.capabilityContributions()
      },
      prepareMcpLaunch: input => service.prepareMcpLaunch(input),
    },
    shells: { list: async () => {
      await prepared
      return service.shellContributions()
    } },
    themesReady,
    speech: createExtensionSpeechBackend({
      list: async () => {
        await prepared
        return service.inferenceSpeechModels()
      },
      prepare: async (...args) => {
        await prepared
        await service.prepareInference(...args)
      },
      invoke: async (...args) => {
        await prepared
        await service.invokeInference(...args)
      },
    }, (listener) => {
      speechListeners.add(listener)
      return () => {
        speechListeners.delete(listener)
      }
    }),
    inference: {
      imageReaders: async () => {
        await prepared
        return service.inferenceImageReaders()
      },
      imageModels: async () => {
        await prepared
        return service.inferenceImageModels()
      },
      models: async () => {
        await prepared
        return service.inferenceModels()
      },
      prepare: async (...args) => {
        await prepared
        await service.prepareInference(...args)
      },
      list: async () => {
        await prepared
        return service.inferenceContributions()
      },
      invoke: async (id, revision, input) => {
        await prepared
        return service.invokeInference(id, revision, input)
      },
      reset: () => service.resetInference(),
    },
    withStoppedStorage: operation => prepared.then(() => messageChannels.withStoppedStorage(() => service.withStoppedStorage(operation))),
    conditions: service.conditions,
    dispose,
    agent: {
      releaseAllRuns: () => service.releaseAllRuns(),
      releaseRun: runId => service.releaseRun(runId),
      readResource: (input, signal) => service.readAgentResource(input, signal),
      list: async () => {
        await prepared
        return service.agentContributions()
      },
      invoke: async (input, signal) => {
        await prepared
        return service.invokeAgent(input, signal)
      },
    },
    inspect: async (id) => {
      await prepared
      return service.inspect(id)
    },
    async reviewPackage(path: string) {
      await prepared
      const review = await reviewResult(() => service.review(path, false))
      const current = window()
      if (!current || current.isDestroyed()) {
        if ('token' in review)
          service.cancelInstall(review.token)
        return
      }
      current.webContents.send(EXTENSION_IPC.review, review)
    },
  }
}
