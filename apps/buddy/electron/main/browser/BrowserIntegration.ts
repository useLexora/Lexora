import type { BrowserWindow, WebContents } from 'electron'
import type { LocalEndpoint } from '../../../platform/ipc/localTransport'
import type { BrowserAdapterIssueLeaseParams } from '../../../shared/browser/browserAdapterProtocol'
import type { DesktopBrowserMovePresentationInput, DesktopBrowserPageIdentity, DesktopBrowserPresentationInput, DesktopBrowserState } from '../../../shared/browser/browserDesktopApi'
import type { BrowserPageCommand } from '../../../shared/browser/browserPageTools'
import type { BrowserPreferences } from '../../../shared/browser/browserPreferences'
import type { ApplicationDiagnosticReporter } from '../../../shared/diagnostics/applicationDiagnostic'
import type { DesktopNetwork } from '../network/DesktopNetwork'
import type { createCredentialVault } from '../secrets/CredentialVault'
import type { BrowserDownloadCompletion } from './BrowserDownloads'
import type { BrowserMenuAction } from './browserPageMenu'
import type { DetachedNavigation } from './DetachedBrowserWindow'
import { lstat } from 'node:fs/promises'
import { app, clipboard, dialog, Notification, shell } from 'electron'
import { canKeepBrowserPageDetached } from '../../../shared/browser/browserDesktopApi'
import { DESKTOP_IPC_CHANNELS } from '../../shared/desktopApi'
import { resolveContextContentWindow } from '../contentWindows'
import { BrowserAdapterServer } from './BrowserAdapterServer'
import { BrowserAdapterTestLeasePublisher } from './BrowserAdapterTestLeasePublisher'
import { BrowserDataService } from './BrowserDataService'
import { BrowserDownloads } from './BrowserDownloads'
import { BrowserHost } from './BrowserHost'
import { BrowserOperationGuard } from './BrowserOperationGuard'
import { browserPageMenu } from './browserPageMenu'
import { BrowserPasswords } from './BrowserPasswords'
import { BrowserPresentationHost } from './BrowserPresentationHost'
import { BrowserScreenshotService } from './BrowserScreenshotService'
import { createChromiumBackend } from './chromium/createChromiumBackend'
import { createIndependentBackend } from './independent/createIndependentBackend'

interface BrowserIntegrationOptions {
  vault?: ReturnType<typeof createCredentialVault>
  isTaskLinked?: () => boolean
  onActivityError?: () => void
  endpoint: LocalEndpoint
  networkGet?: DesktopNetwork['get']
  getPreferences: () => BrowserPreferences
  notificationsEnabled?: () => boolean
  getLanguage?: () => 'en-US' | 'zh-CN'
  testBrokerSocketPath?: string
  report?: ApplicationDiagnosticReporter
}

export class BrowserIntegration {
  readonly #adapter: BrowserAdapterServer
  readonly passwords?: BrowserPasswords
  readonly data: BrowserDataService
  readonly screenshots: BrowserScreenshotService
  readonly #presentation: BrowserPresentationHost = new BrowserPresentationHost((sessionId, visible) => this.host?.setSurface({ sessionId, visible }, 'presentation'), {
    resolveContextWindow: resolveContextContentWindow,
    locationsChanged: () => this.#send(DESKTOP_IPC_CHANNELS.browserPresentationLocationsChanged),
    language: () => this.#options.getLanguage?.() ?? 'zh-CN',
    closePage: (sessionId, pageId) => {
      const host = this.host
      if (!host || host.getState(sessionId).pageId !== pageId)
        return
      const cleanup = host.close(sessionId)
      void cleanup.catch(() => this.#options.report?.({ component: 'desktop.browser', event: 'browser.close.failed', level: 'warn' }))
      this.#send(DESKTOP_IPC_CHANNELS.browserDetachedPageClosed, { sessionId, pageId })
    },
    find: async (input) => {
      const host = this.host
      if (!host?.hasPage(input) || !this.#presentation.isDetached(input.sessionId) || !canKeepBrowserPageDetached(host.getState(input.sessionId)))
        return null
      return host.findInPage(input)
    },
    navigate: (sessionId, pageId, action) => {
      void this.#navigateDetached(sessionId, pageId, action).catch(() => {
        this.#options.report?.({ component: 'desktop.browser', event: 'browser.navigation.failed', level: 'warn' })
      })
    },
  })

  #window: BrowserWindow | null = null
  readonly #operations = new BrowserOperationGuard()
  #host: BrowserHost | null = null
  #adapterReady?: Promise<void>
  #testLeasePublisher: BrowserAdapterTestLeasePublisher | null = null
  readonly #closingHosts = new Set<Promise<void>>()

  readonly #options: BrowserIntegrationOptions

  constructor(options: BrowserIntegrationOptions) {
    this.#options = options
    this.#adapter = new BrowserAdapterServer({ getHost: () => this.host?.runtime.adapter ?? null, endpoint: options.endpoint })
    if (options.vault)
      this.passwords = new BrowserPasswords(options.vault, () => this.#send(DESKTOP_IPC_CHANNELS.browserAutofillChanged))
    this.data = new BrowserDataService(() => this.host, this.#operations)
    this.screenshots = new BrowserScreenshotService()
  }

  get host(): BrowserHost | null {
    return this.#host?.isDisposed ? null : this.#host
  }

  bindWindow(window: BrowserWindow): void {
    this.#window = window
    this.#presentation.bindWindow(window)
  }

  acquirePresentation(window: BrowserWindow): string {
    return this.#presentation.acquire(window)
  }

  async present(window: BrowserWindow, input: DesktopBrowserPresentationInput): Promise<string | null> {
    if (!this.host?.hasPage(input)) {
      if (!input.visible || input.previewOnly)
        return null
      throw new Error('BROWSER_PAGE_FAILED')
    }
    return this.#presentation.present(window, input)
  }

  movePresentation(window: BrowserWindow, input: DesktopBrowserMovePresentationInput): void {
    const state = this.host?.getState(input.sessionId)
    if (!state || state.pageId !== input.pageId)
      throw new Error('BROWSER_PAGE_FAILED')
    const detaching = input.destination === 'window' && !this.#presentation.isDetached(input.sessionId)
    this.#presentation.move(window, state, input.destination)
    if (detaching)
      void this.host?.findInPage({ sessionId: state.sessionId, pageId: state.pageId, documentVersion: state.documentVersion ?? 0, action: 'dismiss' }).catch(() => {})
  }

  getContextWindow(sessionId: string): BrowserWindow | null {
    return this.#presentation.getContextWindow(sessionId)
  }

  getDetachedSessions(): string[] {
    return this.#presentation.getDetachedSessions()
  }

  async #navigateDetached(sessionId: string, pageId: string, action: DetachedNavigation): Promise<void> {
    const host = this.host
    if (!host || !this.#presentation.isDetached(sessionId))
      return
    const state = host.getState(sessionId)
    if (state.pageId !== pageId || !canKeepBrowserPageDetached(state))
      return
    await this.#navigatePage(host, sessionId, action)
  }

  async #navigatePage(host: BrowserHost, sessionId: string, action: DetachedNavigation): Promise<void> {
    host.takeControl(sessionId)
    if (action === 'back')
      host.goBack(sessionId)
    else if (action === 'forward')
      host.goForward(sessionId)
    else if (action === 'stop')
      host.stop(sessionId)
    else
      await host.reload(sessionId)
  }

  #pageShortcut({ sessionId, pageId }: DesktopBrowserPageIdentity, command: BrowserPageCommand): void {
    this.#presentation.pageShortcut(sessionId, command, () => {
      this.#send(DESKTOP_IPC_CHANNELS.browserPageShortcut, { sessionId, pageId, command })
    })
  }

  async #pageMenuAction(state: DesktopBrowserState, getPage: () => WebContents | null, action: BrowserMenuAction, url?: string): Promise<void> {
    const host = this.host
    const page = getPage()
    if (!page || !host?.hasPage(state))
      return
    const current = host.getState(state.sessionId)
    if (!current.visible || current.controller !== 'human' || current.workState === 'working' || current.controlEpoch !== state.controlEpoch
      || current.documentVersion !== state.documentVersion || current.url !== state.url || current.status !== state.status) {
      return
    }
    switch (action) {
      case 'copy': return page.copy()
      case 'copy-address':
        if (url)
          clipboard.writeText(url)
        return
      case 'external':
        if (url && current.profileMode === 'default')
          await shell.openExternal(url)
        return
      case 'new-tab':
        if (url)
          await host.openMenuLink(current, url)
        return
      case 'find': return this.#pageShortcut(current, 'find')
      default: return this.#navigatePage(host, state.sessionId, action)
    }
  }

  async #confirmExternal(url: string, { sessionId, pageId }: DesktopBrowserPageIdentity) {
    const window = this.getContextWindow(sessionId) ?? this.#window
    const host = this.host
    if (!window || !host || window.isDestroyed() || !URL.canParse(url))
      return
    const state = host.getState(sessionId)
    const target = new URL(url)
    if (!state.visible || state.pageId !== pageId || !['mailto:', 'tel:'].includes(target.protocol) || target.host)
      return
    const english = this.#options.getLanguage?.() === 'en-US'
    const result = await dialog.showMessageBox(window, {
      type: 'question',
      message: english ? 'Open this link in an external application?' : '使用外部应用打开此链接？',
      detail: target.href,
      buttons: english ? ['Cancel', 'Open'] : ['取消', '打开'],
      defaultId: 0,
      cancelId: 0,
    })
    if (result.response !== 1 || this.host !== host || window.isDestroyed() || !host.hasPage({ sessionId, pageId }))
      return
    const current = host.getState(sessionId)
    if (current.visible && current.pageId === pageId && current.controlEpoch === state.controlEpoch && current.documentVersion === state.documentVersion)
      await shell.openExternal(target.href)
  }

  #downloadsChanged(completed?: BrowserDownloadCompletion) {
    const focused = Boolean(this.#window && !this.#window.isDestroyed() && this.#window.isFocused())
    const visibleFilename = completed && !completed.incognito ? completed.filename : undefined
    this.#send(DESKTOP_IPC_CHANNELS.browserDownloadsChanged, focused ? visibleFilename : undefined)
    if (!completed || focused || !this.#options.notificationsEnabled?.() || !Notification.isSupported())
      return
    try {
      const english = this.#options.getLanguage?.() === 'en-US'
      const body = completed.incognito || !completed.filename
        ? (english ? 'Download complete' : '下载完成')
        : (english ? `Download complete: ${completed.filename}` : `下载完成：${completed.filename}`)
      const notification = new Notification({ title: 'Lexora', body, silent: true })
      const targetPath = !completed.incognito ? completed.path : undefined
      if (targetPath) {
        notification.on('click', () => {
          void lstat(targetPath).then((info) => {
            if (info.isFile())
              shell.showItemInFolder(targetPath)
          }).catch(() => {})
        })
      }
      notification.show()
    }
    catch {
      this.#options.report?.({ component: 'desktop.browser', event: 'browser.download.notification.failed', level: 'warn' })
    }
  }

  #startHost(): void {
    if (this.host)
      return
    this.#host = new BrowserHost({
      backends: { chromium: () => createChromiumBackend(this.#options.networkGet), firefox: createIndependentBackend },
      passwords: this.passwords,
      onChildTabOpened: child => this.#send(DESKTOP_IPC_CHANNELS.browserChildTabOpened, child),
      onChildTabClosed: page => this.#send(DESKTOP_IPC_CHANNELS.browserDetachedPageClosed, page),
      downloads: new BrowserDownloads({
        preferences: () => {
          const preferences = this.#options.getPreferences()
          return { ...preferences, downloadDirectory: preferences.downloadDirectory || app.getPath('downloads') }
        },
        changed: completed => this.#downloadsChanged(completed),
      }),
      openExternal: (url, source) => {
        void this.#confirmExternal(url, source).catch(() => this.#options.report?.({ component: 'desktop.browser', event: 'browser.external.failed', level: 'warn' }))
      },
      onHumanInput: sessionId => this.#presentation.dismissOverlay(sessionId),
      onPageShortcut: (state, command) => this.#pageShortcut(state, command),
      onPageMenu: (state, params) => {
        const language = this.#options.getLanguage?.() ?? 'zh-CN'
        this.#presentation.showPageMenu(state.sessionId, getPage => browserPageMenu(state, params, language, (action, url) => {
          void this.#pageMenuAction(state, getPage, action, url).catch(() => {
            this.#options.report?.({ component: 'desktop.browser', event: 'browser.menu.failed', level: 'warn' })
          })
        }))
      },
      isContextSurface: sessionId => !!this.getContextWindow(sessionId),
      isDetachedSurface: sessionId => this.#presentation.isDetached(sessionId),
      getFreezeDelay: (visible) => {
        if (!this.#options.isTaskLinked?.())
          return null
        const preferences = this.#options.getPreferences()
        return (visible ? preferences.freezeForeground : preferences.freezeBackground)
          ? preferences.freezeDelaySeconds * 1000
          : null
      },
      onActivityError: this.#options.onActivityError,
      createPage: (descriptor, contents) => this.#presentation.createPage(descriptor, contents),
      operations: this.#operations,
      getDefaultZoomFactor: () => this.#options.getPreferences().defaultZoomFactor,
      requestGuestAttachment: () => {
        this.#send(DESKTOP_IPC_CHANNELS.browserGuestsChanged)
      },
      revokeSession: id => this.#adapter.revokeSession(id),
    })
    this.#host.onDidChange((change) => {
      if (change.kind === 'session' && change.status === 'closed')
        this.#presentation.sessionClosed(change.state.sessionId)
      if (change.kind === 'session' || (change.kind === 'guest' && change.status === 'detached'))
        this.#send(DESKTOP_IPC_CHANNELS.browserGuestsChanged)
    })
    this.#host.onDidChange((change) => {
      if (change.kind === 'state') {
        this.#presentation.updateState(change.state)
        this.#send(DESKTOP_IPC_CHANNELS.browserStateChanged, change.state)
      }
    })
    this.#host.onDidChange((change) => {
      if (change.kind === 'state')
        this.#testLeasePublisher?.publish(structuredClone(change.state))
    })
    this.#host.onDidChange((change) => {
      if (change.kind === 'state')
        return
      const sessionId = change.kind === 'session' ? change.state.sessionId : change.sessionId
      const common = { sessionId, revision: change.revision, component: 'desktop.browser' }
      if (change.kind === 'timing') {
        this.#options.report?.({ ...common, event: `browser.timing.${change.phase}`, level: 'info', durationMs: change.durationMs })
      }
      else if (change.kind === 'action') {
        this.#options.report?.({ ...common, event: `browser.action.${change.phase}${change.phase === 'failed' ? `.${change.effect.replaceAll('-', '_')}` : ''}`, level: change.phase === 'failed' ? 'warn' : 'info', operationId: change.operationId, method: change.action, ...(change.errorCode ? { errorCode: change.errorCode } : {}) })
      }
      else {
        this.#options.report?.({ ...common, event: `browser.${change.kind}.${change.kind === 'control' ? change.controller : change.status}`, level: 'info' })
      }
    })
  }

  closeWindow(): void {
    this.#presentation.detachWindow()
    this.#window = null
  }

  #send(channel: string, ...args: unknown[]): void {
    const window = this.#window
    if (window && !window.isDestroyed() && !window.webContents.isDestroyed() && !window.webContents.isCrashed())
      window.webContents.send(channel, ...args)
  }

  #stopHost(): void {
    const host = this.#host
    host?.dispose()
    if (host) {
      const pending = host.whenIdle().finally(() => this.#closingHosts.delete(pending))
      this.#closingHosts.add(pending)
    }
    this.#host = null
  }

  async start(): Promise<void> {
    this.#startHost()
    // Only the test broker issues leases proactively. Ordinary browser sessions
    // and the workbench do not require the external adapter socket.
    if (this.#options.testBrokerSocketPath) {
      await this.#ensureAdapter()
      this.#testLeasePublisher = new BrowserAdapterTestLeasePublisher({
        brokerSocketPath: this.#options.testBrokerSocketPath,
        issueLease: input => this.#adapter.issueLease(input),
      })
    }
  }

  async #ensureAdapter() {
    if (!this.host)
      throw new Error('BROWSER_SESSION_NOT_FOUND')
    this.#adapterReady ??= this.#adapter.start().catch(() => {
      this.#adapterReady = undefined
      this.#options.report?.({ component: 'desktop.browser', event: 'browser.adapter.start_failed', level: 'warn' })
      throw Object.assign(new Error('Browser adapter is unavailable'), { code: 'BROWSER_SESSION_NOT_FOUND' })
    })
    await this.#adapterReady
    if (!this.host)
      throw new Error('BROWSER_SESSION_NOT_FOUND')
  }

  async createAdapterLease(input: BrowserAdapterIssueLeaseParams, signal?: AbortSignal) {
    signal?.throwIfAborted()
    await this.#ensureAdapter()
    signal?.throwIfAborted()
    return this.#adapter.issueLease(input)
  }

  async stop(): Promise<void> {
    this.#stopHost()
    await Promise.all([...this.#closingHosts])
    this.#testLeasePublisher?.dispose()
    this.#testLeasePublisher = null
    const ready = this.#adapterReady
    if (ready) {
      await ready.then(() => this.#adapter.dispose(), () => {})
      this.#adapterReady = undefined
    }
    this.#presentation.dispose()
  }
}
