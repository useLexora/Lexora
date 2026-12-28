import type { DesktopAppApi, DesktopOpenTarget } from '../../shared/desktopAppApi'
import { ipcRenderer } from 'electron'
import { desktopTargetRequestSchema } from '../../../shared/service/localServiceProtocol'
import { DESKTOP_IPC_CHANNELS } from '../../shared/desktopIpc'
import { subscribe } from '../subscribe'
import { createSshApi, createWorkspaceRuntimeApi, createWslApi } from './workspace'

export function createAppApi(platform: NodeJS.Platform): DesktopAppApi {
  const quitListeners = new Set<(requestId: string) => Promise<boolean>>()
  async function prepareQuit(_event: Electron.IpcRendererEvent, input: { requestId?: unknown }) {
    const requestId = input?.requestId
    if (typeof requestId !== 'string' || !requestId)
      return
    const results = await Promise.allSettled([...quitListeners].map(async listener => listener(requestId)))
    const saved = results.every(result => result.status === 'fulfilled' && result.value === true)
    ipcRenderer.send(DESKTOP_IPC_CHANNELS.appPrepareQuitAck, { requestId, saved })
  }

  return Object.freeze<DesktopAppApi>({
    performance: Object.freeze<DesktopAppApi['performance']>({
      snapshot: () => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.appPerformanceSnapshot),
      capture: request => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.appPerformanceCapture, { target: request.target, pid: request.pid }),
    }),
    logs: Object.freeze<DesktopAppApi['logs']>({
      report: input => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.appLogsReport, input),
      exportDiagnostics: input => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.appLogsExportDiagnostics, { launch: input.launch, anchor: input.anchor ? { ...input.anchor } : undefined }),
      query: input => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.appLogsQuery, {
        ...input,
        anchor: input.anchor ? { launchId: input.anchor.launchId, sequence: input.anchor.sequence } : undefined,
      }),
    }),
    startup: Object.freeze<DesktopAppApi['startup']>({
      getState: () => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.appStartupGetState),
      onStateChanged: listener => subscribe(DESKTOP_IPC_CHANNELS.appStartupStateChanged, listener),
      reportLifecycle: report => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.appStartupReport, report),
    }),
    updates: Object.freeze<DesktopAppApi['updates']>({
      download: version => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.appUpdatesDownload, { version }),
      cancelDownload: version => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.appUpdatesCancelDownload, { version }),
      install: version => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.appUpdatesInstall, { version }),
      openPackage: version => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.appUpdatesOpenPackage, { version }),
      openDownloadDirectory: () => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.appUpdatesOpenDirectory),
      getCacheSummary: () => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.appUpdatesCacheSummary),
      clearCache: () => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.appUpdatesClearCache),
      getState: () => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.appUpdatesState),
      onChanged: listener => subscribe(DESKTOP_IPC_CHANNELS.appUpdatesChanged, listener),
      acknowledge: input => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.appUpdatesAcknowledge, { version: input.version, action: input.action, ...(input.action === 'snooze' ? { delay: input.delay } : {}) }),
      takeReminder: () => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.appUpdatesTakeReminder),
    }),
    checkForUpdates: () => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.appCheckForUpdates),
    getInfo: () => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.appGetInfo),
    ssh: createSshApi(),
    workspaceRuntime: createWorkspaceRuntimeApi(),
    wsl: createWslApi(platform),
    getSandboxStatus: () => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.appGetSandboxStatus),
    setupSandbox: () => ipcRenderer.invoke(DESKTOP_IPC_CHANNELS.appSetupSandbox),
    onQuitPreparationCancelled: listener => subscribe(DESKTOP_IPC_CHANNELS.appCancelQuitPreparation, (input: { requestId: string }) => listener(input.requestId)),
    onBeforeQuit: (listener) => {
      if (!quitListeners.size)
        ipcRenderer.on(DESKTOP_IPC_CHANNELS.appPrepareQuit, prepareQuit)
      quitListeners.add(listener)
      return () => {
        quitListeners.delete(listener)
        if (!quitListeners.size)
          ipcRenderer.off(DESKTOP_IPC_CHANNELS.appPrepareQuit, prepareQuit)
      }
    },
    onOpenTarget: (listener) => {
      const stopLegacy = subscribe<DesktopOpenTarget>(DESKTOP_IPC_CHANNELS.appOpenTarget, target => void listener(target).catch(() => {}))
      const stopRequests = subscribe(DESKTOP_IPC_CHANNELS.appOpenTargetRequest, (raw) => {
        const { requestId, intent } = desktopTargetRequestSchema.parse(raw)
        const target: DesktopOpenTarget = intent.kind === 'tasks' && intent.conversationId ? { conversationId: intent.conversationId } : { kind: intent.kind }
        void Promise.resolve().then(() => listener(target)).catch(() => false).then((opened) => {
          ipcRenderer.send(DESKTOP_IPC_CHANNELS.appOpenTargetAck, { requestId, opened: opened === true })
        })
      })
      return () => {
        stopLegacy()
        stopRequests()
      }
    },
    onHidden: listener => subscribe(DESKTOP_IPC_CHANNELS.appHidden, listener),
    openFeedbackIssue: feedback => ipcRenderer.invoke(
      DESKTOP_IPC_CHANNELS.appOpenFeedbackIssue,
      { feedback },
    ),
    openReleasePage: url => ipcRenderer.invoke(
      DESKTOP_IPC_CHANNELS.appOpenReleasePage,
      { url },
    ),
  })
}
