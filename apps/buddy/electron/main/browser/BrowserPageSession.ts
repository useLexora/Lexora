import type { ContextMenuParams, Input, MouseInputEvent, Result, WebContents, WebContentsConsoleMessageEventParams } from 'electron'
import type { EventEmitter } from 'node:events'
import type { BrowserErrorCode } from '../../../shared/browser'
import type { DesktopBrowserError, DesktopBrowserGuestDescriptor, DesktopBrowserState } from '../../../shared/browser/browserDesktopApi'
import type { BrowserCertificateInteraction, BrowserPasswordOptions } from '../../../shared/browser/browserInteraction'
import type { BrowserPageCommand } from '../../../shared/browser/browserPageTools'
import type { BrowserPasswordAnswer } from '../../../shared/browser/browserPasswords'
import type { BrowserLocateElementInput, BrowserPickResult } from '../../../shared/browser/browserSelection'
import type { BrowserPageOwner } from '../../../shared/browser/session'
import type { BrowserOperationGuard } from './BrowserOperationGuard'
import type { BrowserInteractionHandlers } from './BrowserPageInteractions'
import type { BrowserPasswords } from './BrowserPasswords'
import type { BrowserSecurityPage, BrowserSecuritySession } from './BrowserSecurityPolicy'
import { randomUUID } from 'node:crypto'
import { DESKTOP_BROWSER_ERROR_CODES } from '../../../shared/browser/browserDesktopApi'
import { browserPageCommand } from '../../../shared/browser/browserPageTools'
import { browserZoomFactorSchema, stepBrowserZoom } from '../../../shared/browser/browserPreferences'
import { BrowserCertificates } from './BrowserCertificates'
import { BrowserDebugger } from './BrowserDebugger'
import { BrowserElementPicker } from './BrowserElementPicker'
import { BrowserFavicon } from './BrowserFavicon'
import { BrowserHostError } from './BrowserHostError'
import { BrowserNetworkAuthorization } from './BrowserNetworkAuthorization'
import { BrowserPageActivity } from './BrowserPageActivity'
import { BrowserPageDiagnostics } from './BrowserPageDiagnostics'
import { BrowserPageDialogs } from './BrowserPageDialogs'
import { BrowserPageFeedback } from './BrowserPageFeedback'
import { BrowserPageFind } from './BrowserPageFind'
import { BrowserPageInteractions } from './BrowserPageInteractions'
import { BrowserPasswordGrant, BrowserPasswordPrompt } from './BrowserPasswordPrompt'
import { browserNavigationTarget, BrowserSecurityPolicy, isLoopbackBrowserUrl } from './BrowserSecurityPolicy'
import { SemanticBrowserDriver } from './SemanticBrowserDriver'

export interface BrowserPage extends BrowserSecurityPage {
  downloadURL?: WebContents['downloadURL']
  executeJavaScriptInIsolatedWorld?: WebContents['executeJavaScriptInIsolatedWorld']
  debugger: BrowserSecurityPage['debugger'] & Pick<WebContents['debugger'], 'on' | 'off'>
  isCurrentlyAudible: () => boolean
  getBackgroundThrottling: () => boolean
  setBackgroundThrottling: (allowed: boolean) => void
  getZoomFactor: () => number
  setZoomFactor: (factor: number) => void
  setZoomMode: (mode: 'isolated') => void
  capturePage: () => Promise<{
    getSize: () => { height: number, width: number }
    toPNG: () => Uint8Array
  }>
  close: WebContents['close']
  findInPage: WebContents['findInPage']
  stopFindInPage: WebContents['stopFindInPage']
  openDevTools: WebContents['openDevTools']
  closeDevTools: WebContents['closeDevTools']
  isDevToolsOpened: WebContents['isDevToolsOpened']
  focus: () => void
  sendInputEvent: WebContents['sendInputEvent']
  insertText: WebContents['insertText']
  getTitle: () => string
  getURL: () => string
  isDestroyed: () => boolean
  isLoading: WebContents['isLoading']
  loadURL: (url: string) => Promise<unknown>
  navigationHistory: {
    canGoBack: () => boolean
    canGoForward: () => boolean
    getActiveIndex: () => number
    getEntryAtIndex: (index: number) => { url: string } | null
    goBack: () => void
    goForward: () => void
    removeEntryAtIndex: (index: number) => boolean
  }
  off: WebContents['off']
  on: WebContents['on']
  reload: () => void
  session: BrowserSecuritySession
  stop: () => void
}

export type BrowserSessionState = Omit<DesktopBrowserState, 'security'>

interface BrowserPageDeferred {
  promise: Promise<BrowserPage>
  reject: (error: Error) => void
  resolve: (page: BrowserPage) => void
}

interface BrowserPageSessionOptions {
  interactions?: BrowserInteractionHandlers
  operationTimeoutMs?: number
  cleanupTimeoutMs?: number
  getFreezeDelay: (visible: boolean) => number | null
  onActivityError: () => void
  createId: () => string
  descriptor: DesktopBrowserGuestDescriptor
  getDefaultZoomFactor: () => number
  onGuestChanged: (status: 'attached' | 'detached' | 'crashed') => void
  onHumanInput: () => void
  onPageShortcut?: (state: DesktopBrowserState, command: BrowserPageCommand) => void
  onPageMenu?: (state: DesktopBrowserState, params: ContextMenuParams) => void
  onStateChanged: (state: DesktopBrowserState) => void
  isCurrent: () => boolean
  operations: BrowserOperationGuard
  state: BrowserSessionState
}

export class BrowserPageSession {
  hasFormDraft = false
  manualTaskId?: string
  manualClaim?: { conversationId: string, owner: BrowserPageOwner }

  get temporary(): boolean {
    return !!this.state.background && !(this.hasFormDraft && this.attached && /^https?:/.test(this.state.url))
  }

  get owner() {
    return this.state.owner ?? this.manualClaim?.owner
  }

  get conversationId() {
    return this.manualClaim?.conversationId ?? this.state.conversationId
  }

  runtimeState(): DesktopBrowserState {
    const state = snapshot(this.state)
    return this.manualClaim ? { ...state, ...this.manualClaim } : state
  }

  get certificateException(): BrowserCertificateInteraction | undefined {
    return this.certificates.document
  }

  get certificateExpired(): boolean {
    return this.certificates.expired
  }

  readonly certificates: BrowserCertificates
  readonly tabId: string
  readonly pendingRequests = new Set<Promise<void>>()
  readonly networkAuthorization = new BrowserNetworkAuthorization()
  readonly interactions: BrowserPageInteractions
  #favicon?: BrowserFavicon
  #provisional?: { sequence: number, url: string, previousUrl: string, download?: string[] }
  readonly diagnostics = new BrowserPageDiagnostics()
  dialogs?: BrowserPageDialogs
  actionTail = Promise.resolve()
  activeNavigationSequence: number | null = null
  agentActionDepth = 0
  readonly descriptor: DesktopBrowserGuestDescriptor
  #listeners: Array<() => void> = []
  #securityListeners: Array<() => void> = []
  mainFrameCommitSequence: number | null = null
  documentReadySequence: number | null = null
  readonly #activeOperations = new Map<BrowserPage, number>()
  #drained = Promise.resolve()
  #cleanupResult: Promise<void> | null = null
  readonly #destroyedPages = new WeakSet<BrowserPage>()
  #backgroundThrottling = true
  documentVersion = 0
  locationRevision = 0
  elementPicker: BrowserElementPicker | null = null
  #pickRequest: string | null = null
  readonly passwordGrant = new BrowserPasswordGrant()
  #passwordPrompt?: BrowserPasswordPrompt
  navigationSequence = 0
  page: BrowserPage | null = null
  #connection: BrowserDebugger | null = null
  #activity: BrowserPageActivity | null = null
  pageReady = createBrowserPageDeferred()
  securityPolicy: BrowserSecurityPolicy | null = null
  feedback: BrowserPageFeedback | null = null
  semanticDriver: SemanticBrowserDriver | null = null
  shouldClearBootstrapHistory = true
  readonly state: BrowserSessionState
  stoppedNavigationSequence: number | null = null
  readonly #options: BrowserPageSessionOptions

  constructor(options: BrowserPageSessionOptions) {
    this.#options = options
    this.state = options.state
    this.certificates = new BrowserCertificates(this, options.isCurrent)
    this.interactions = new BrowserPageInteractions(this.state, options.interactions ?? {}, () => this.publish())
    this.tabId = this.state.owner?.tabId ?? `t${randomUUID().replaceAll('-', '').slice(0, 12)}`
    this.descriptor = options.descriptor
  }

  async pickElement(requestId: string): Promise<BrowserPickResult> {
    const picker = this.elementPicker
    if (!picker || this.state.status !== 'ready' || !this.state.visible || this.state.controller !== 'human')
      return { status: 'unavailable' }
    this.#pickRequest = requestId
    try {
      return await this.runWhileActive(() => this.#pickRequest === requestId ? picker.start(requestId) : Promise.resolve({ status: 'cancelled' } as const), { timeoutMs: null })
    }
    finally {
      if (this.#pickRequest === requestId)
        this.#pickRequest = null
    }
  }

  async locateElement(input: BrowserLocateElementInput, ownsSurface: () => boolean): Promise<boolean> {
    const current = () => ownsSurface() && input.source.pageId === this.state.pageId && input.source.url === this.state.url
      && input.source.documentVersion === this.documentVersion && this.state.status === 'ready' && this.state.controller === 'human'
    if (!current())
      return false
    return this.runWhileActive(() => current() ? this.elementPicker?.locate(input, current) ?? Promise.resolve(false) : Promise.resolve(false))
  }

  cancelElementPick(requestId?: string): void {
    if (!requestId || this.#pickRequest === requestId)
      this.#pickRequest = null
    this.elementPicker?.cancel(requestId)
  }

  async requestPassword(origin: string, passwords?: BrowserPasswords, options?: BrowserPasswordOptions, turn?: object): Promise<BrowserPasswordAnswer | null> {
    const id = randomUUID()
    const prompt = new BrowserPasswordPrompt({
      ...options,
      kind: 'password',
      requestId: id,
      sessionId: this.state.sessionId,
      origin,
      privateMode: this.state.profileMode !== 'default',
      certificate: this.certificateException,
    }, (message, signal) => this.networkAuthorization.interact(message, signal))
    this.#passwordPrompt = prompt
    try {
      return await prompt.wait(() => {
        this.state.passwordRequest = { id, origin, ...options }
        this.publish()
      }, passwords, this.passwordGrant, turn)
    }
    finally {
      if (this.#passwordPrompt === prompt)
        this.cancelPasswordRequest()
      this.publish()
    }
  }

  async respondToPassword(id: string, password: BrowserPasswordAnswer | null): Promise<boolean> {
    if (this.state.passwordRequest?.id !== id || !this.#passwordPrompt || this.certificateExpired)
      return false
    return this.#passwordPrompt.respond(password)
  }

  cancelPasswordRequest(): void {
    this.#passwordPrompt?.cancel()
    this.#passwordPrompt = undefined
    delete this.state.passwordRequest
  }

  invalidateElementReferences(): void {
    this.cancelPasswordRequest()
    void this.feedback?.clear()
    this.documentVersion += 1
    this.state.documentVersion = this.documentVersion
    this.cancelElementPick()
  }

  async setZoomFactor(factor: number | null): Promise<DesktopBrowserState> {
    this.#options.operations.assertCanMutate()
    const page = this.requirePage()
    this.cancelElementPick()
    page.setZoomFactor(browserZoomFactorSchema.parse(factor ?? this.#options.getDefaultZoomFactor()))
    this.state.zoomFactor = page.getZoomFactor()
    this.semanticDriver?.invalidateDocument()
    this.publish()
    return snapshot(this.state)
  }

  publish(): void {
    if (!this.#options.isCurrent())
      return
    if (this.state.status !== 'loading')
      delete this.state.pendingUrl
    const { profileMode, workState, controller, devToolsOpen } = this.state
    const working = workState === 'working' || controller === 'agent' || (this.owner && !this.owner.turn)
    this.diagnostics.setRecording(!!this.page && !this.#connection?.disposed
      && profileMode === 'default' && workState !== 'user_controlled' && !!(devToolsOpen || working))
    void this.updateActivity().catch(this.#options.onActivityError)
    this.#options.onStateChanged({ ...snapshot(this.state), documentVersion: this.documentVersion })
  }

  updateActivity(): Promise<void> {
    this.#updateBackgroundThrottling()
    return this.#activity?.update() ?? Promise.resolve()
  }

  markActive(): void {
    void this.#activity?.markActive().catch(this.#options.onActivityError)
  }

  resumePage(): Promise<void> {
    if (this.#connection?.disposed)
      return Promise.reject(new BrowserHostError('BROWSER_PAGE_FAILED', 'Browser guest is being released'))
    return this.#activity?.resume() ?? Promise.resolve()
  }

  async runWhileActive<T>(operation: () => Promise<T>, options: { timeoutMs?: number | null } = {}): Promise<T> {
    const page = this.requirePage()
    const connection = this.#connection!
    const activity = this.#activity
    this.#activeOperations.set(page, (this.#activeOperations.get(page) ?? 0) + 1)
    try {
      this.#updateBackgroundThrottling()
      return await connection.run(() => activity?.run(() => connection.run(operation, options)) ?? operation(), options)
    }
    finally {
      const remaining = this.#activeOperations.get(page)! - 1
      if (remaining === 0)
        this.#activeOperations.delete(page)
      else
        this.#activeOperations.set(page, remaining)
      if (this.page === page)
        this.#updateBackgroundThrottling()
    }
  }

  abortOperations(reason: Error = new BrowserHostError('BROWSER_PAGE_FAILED', 'Browser page operation was cancelled')): Promise<void> {
    const connection = this.#connection
    if (!connection || (!connection.disposed && !connection.hasPendingOperations))
      return this.waitForCleanup()
    connection.dispose(reason)
    return this.waitForCleanup()
  }

  waitForCleanup(): Promise<void> {
    return this.#cleanupResult ?? Promise.resolve()
  }

  whenIdle(): Promise<void> {
    return this.#drained
  }

  #updateBackgroundThrottling(): void {
    const page = this.page
    if (!page || page.isDestroyed() || this.#connection?.disposed)
      return
    const allowed = this.state.controller === 'agent' || (this.#activeOperations.get(page) ?? 0) > 0 ? false : this.#backgroundThrottling
    if (page.getBackgroundThrottling() !== allowed)
      page.setBackgroundThrottling(allowed)
  }

  attach(page: BrowserPage, closeChild?: () => void): void {
    if (this.page)
      throw new BrowserHostError('BROWSER_PAGE_FAILED', 'Browser guest has not been released')
    if (!this.#options.isCurrent() || page.isDestroyed())
      throw new BrowserHostError('BROWSER_PAGE_FAILED', 'Browser guest cannot be attached')
    this.page = page
    this.#cleanupResult = null
    this.#backgroundThrottling = page.getBackgroundThrottling()
    this.#connection = new BrowserDebugger(page.debugger, {
      operationTimeoutMs: this.#options.operationTimeoutMs,
      onAbort: reason => this.#destroyPage(page, reason),
    })
    this.feedback = new BrowserPageFeedback(this.#connection, async () => {
      const painted = await page.executeJavaScriptInIsolatedWorld?.(1001, [{
        code: 'new Promise(resolve => { const timer = setTimeout(() => resolve(false), 1000); requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(timer); resolve(true) })) })',
      }])
      if (painted !== true)
        throw new BrowserHostError('BROWSER_PAGE_FAILED', 'Could not confirm a clean browser frame')
    })
    this.elementPicker = new BrowserElementPicker(this.#connection, () => page.getZoomFactor(), this.feedback)
    this.#listen(page.debugger, 'message', (_event: unknown, method: string, params: Record<string, unknown>) => {
      this.elementPicker?.handleDebuggerMessage(method, params)
    })
    this.#activity = new BrowserPageActivity({
      connection: this.#connection,
      getFreezeDelay: () => this.state.controller === 'human'
        && !this.state.devToolsOpen
        && this.state.status !== 'loading'
        && this.agentActionDepth === 0
        && !page.isDestroyed()
        && !page.isCurrentlyAudible()
        ? this.#options.getFreezeDelay(this.state.visible)
        : null,
      onError: this.#options.onActivityError,
      onResumed: () => {
        // CDP 恢复执行后原生视图仍可能隐藏，重应用原节流策略以恢复绘制。
        if (!page.isDestroyed())
          page.setBackgroundThrottling(page.getBackgroundThrottling())
      },
    })
    page.setZoomMode('isolated')
    page.setZoomFactor(this.state.zoomFactor)
    this.semanticDriver = new SemanticBrowserDriver({
      feedback: this.feedback,
      cursorVisible: () => this.page === page && this.state.visible && this.state.workState === 'working',
      connection: this.#connection,
      createId: this.#options.createId,
      page,
    })
    this.dialogs = new BrowserPageDialogs(
      this.#connection,
      () => this.state.workState === 'working' && this.page === page && !this.#connection?.disposed,
      () => !this.semanticDriver || this.semanticDriver.hasSensitiveInputs,
      () => this.state.url,
      page,
    )
    this.#favicon = new BrowserFavicon(page, (favicon) => {
      if (this.page !== page || this.#connection?.disposed || this.state.favicon === favicon)
        return
      this.state.favicon = favicon
      this.publish()
    })
    this.securityPolicy = new BrowserSecurityPolicy({
      interactions: this.interactions,
      adopted: !!closeChild,
      onWindowOpen: details => this.interactions.open(details),
      onDownload: (item) => {
        if (this.page !== page || this.#connection?.disposed)
          return false
        const accepted = this.interactions.download(item)
        this.#settleDownloadNavigation(item.getURLChain())
        return accepted
      },
      authorizeNetwork: this.networkAuthorization.authorize,
      diagnostics: this.diagnostics,
      connection: this.#connection,
      certificates: this.certificates,
      onPermissionDenied: () => {
        if (this.#connection?.disposed || this.page !== page)
          return
        this.state.error = {
          code: 'BROWSER_PERMISSION_DENIED',
          message: 'Browser permission request was denied',
        }
        this.publish()
      },
      onRequestBlocked: (details) => {
        if (details.resourceType !== 'mainFrame' || this.#connection?.disposed || this.page !== page)
          return
        const url = URL.parse(details.url)
        const host = url && (url.protocol === 'https:' || url.protocol === 'http:') ? url.hostname : ''
        this.state.error = {
          code: 'BROWSER_NAVIGATION_BLOCKED',
          ...(host && host.length <= 253 && { blockedHost: host }),
          message: 'Browser navigation was blocked by network policy',
          reason: 'NETWORK_POLICY_BLOCKED',
        }
        this.state.status = 'error'
        this.publish()
      },
      page,
      session: page.session,
    })
    this.#configureSession(page, closeChild)
    if (!closeChild && !this.owner && !page.getURL())
      void this.securityPolicy.prepareNavigation().catch(() => {})
    this.pageReady.resolve(page)
    this.refreshPageState()
    this.publish()
    this.#options.onGuestChanged('attached')
  }

  #settleDownloadNavigation(urls: string[]) {
    const attempt = this.#provisional
    if (!attempt || attempt.sequence !== this.navigationSequence || !urls.includes(attempt.url))
      return
    if (this.state.error && this.state.error.code !== 'BROWSER_PAGE_FAILED')
      return
    attempt.download = urls
    this.activeNavigationSequence = null
    this.state.url = attempt.previousUrl
    this.refreshPageState()
    this.state.error = null
    this.state.status = this.state.url === 'about:blank' ? 'idle' : 'ready'
    this.publish()
  }

  isDownloadNavigation(sequence: number) {
    return this.#provisional?.sequence === sequence && !!this.#provisional.download
  }

  readonly pageFind = new BrowserPageFind()

  #onHumanInput(): void {
    this.markActive()
    this.#options.onHumanInput()
  }

  #configureSession(page: BrowserPage, closeChild?: () => void): void {
    let inputReady = !closeChild
    if (closeChild) {
      this.#listen(page, 'close', closeChild)
      void this.securityPolicy!.prepareNavigation().then(() => {
        inputReady = true
      }, closeChild)
    }
    const syncDevTools = () => {
      this.state.devToolsOpen = !page.isDestroyed() && page.isDevToolsOpened()
      this.publish()
    }
    this.#listen(page, 'devtools-opened', syncDevTools)
    this.#listen(page, 'devtools-closed', syncDevTools)
    this.#listen(page, 'found-in-page', (_event, result: Result) => this.pageFind.found(result))
    this.#listeners.push(() => this.pageFind.stop(page))
    this.#listen(page, 'context-menu', (_event, params: ContextMenuParams) => {
      if (!inputReady || this.agentActionDepth > 0 || this.#pickRequest || !this.state.visible || this.state.controller !== 'human' || this.state.workState === 'working')
        return
      this.#options.onPageMenu?.(snapshot(this.state), params)
    })
    this.#listen(page, 'console-message', (event: WebContentsConsoleMessageEventParams) => {
      if (!this.semanticDriver?.hasProtectedPassword)
        this.diagnostics.log(event)
    })
    this.#listen(page, 'audio-state-changed', () => {
      void this.updateActivity().catch(this.#options.onActivityError)
    })
    this.#listen(page, 'zoom-changed', (_event: unknown, direction: 'in' | 'out') => {
      if (this.agentActionDepth > 0)
        return
      this.#onHumanInput()
      void this.setZoomFactor(stepBrowserZoom(page.getZoomFactor(), direction)).catch(() => {})
    })
    this.#listen(
      page,
      'before-input-event',
      (event: { preventDefault: () => void }, input: Input) => {
        if (!inputReady)
          return event.preventDefault()
        if (this.elementPicker?.handleKey(input)) {
          event.preventDefault()
          this.markActive()
          return
        }
        if (this.#connection?.sendingKeyInput)
          return
        if (this.state.visible && this.#options.onPageShortcut && (input.type === 'keyDown' || input.type === 'rawKeyDown')) {
          const command = browserPageCommand(input.key, input, this.pageFind.active)
          if (command) {
            event.preventDefault()
            if (!input.isAutoRepeat) {
              this.#onHumanInput()
              this.#options.onPageShortcut(snapshot(this.state), command)
            }
            return
          }
        }
        if ((input.type === 'keyDown' || input.type === 'rawKeyDown') && (input.control || input.meta) && !input.alt && ['+', '=', '-', '0'].includes(input.key)) {
          event.preventDefault()
          this.#onHumanInput()
          const factor = input.key === '0' ? null : stepBrowserZoom(page.getZoomFactor(), input.key === '-' ? 'out' : 'in')
          void this.setZoomFactor(factor).catch(() => {})
          return
        }
        if (input.type === 'keyDown' || input.type === 'rawKeyDown') {
          this.#onHumanInput()
          if (!input.isAutoRepeat && (input.key === 'Enter' || input.key === ' '))
            this.interactions.activate()
        }
      },
    )
    this.#listen(
      page,
      'before-mouse-event',
      (event: { preventDefault: () => void }, input: MouseInputEvent) => {
        if (!inputReady)
          return event.preventDefault()
        if (this.elementPicker?.handleMouse(input, () => ({ kind: 'browser', title: this.state.title.trim() || new URL(this.state.url).hostname || this.state.url, url: this.state.url, sessionId: this.state.sessionId, pageId: this.state.pageId, documentVersion: this.documentVersion }))) {
          event.preventDefault()
          this.markActive()
          return
        }
        if (this.#connection?.sendingMouseInput)
          return
        if (input.type === 'mouseMove')
          return this.markActive()
        if (input.type === 'mouseWheel' && (this.state.workState === 'working' || this.state.controller === 'agent')) {
          this.markActive()
          if (!this.state.passwordRequest)
            this.semanticDriver?.invalidateDocument()
          return
        }
        if (input.type === 'contextMenu' || input.type === 'mouseDown' || input.type === 'mouseWheel') {
          this.#onHumanInput()
          if (input.type === 'mouseDown' && (input.button === 'left' || input.button === 'middle'))
            this.interactions.activate()
        }
      },
    )
    this.#listen(page, 'did-start-navigation', (_event, url: string, isInPlace: boolean, isMainFrame: boolean) => {
      if (!isMainFrame || isInPlace || (url === 'about:blank' && this.shouldClearBootstrapHistory))
        return
      if (
        this.shouldClearBootstrapHistory
        && page.getURL() === 'about:blank'
        && this.activeNavigationSequence === null
        && (this.stoppedNavigationSequence === this.navigationSequence || this.state.status === 'error')
      ) {
        return
      }
      if (URL.parse(url)?.origin !== URL.parse(this.state.url)?.origin)
        this.passwordGrant.revoke()
      this.dialogs?.clear()
      this.certificates.start()
      this.pageFind.stop(page)
      this.diagnostics.reset()
      this.invalidateElementReferences()
      const isIndependentNavigation = this.activeNavigationSequence === null
      if (isIndependentNavigation) {
        this.navigationSequence += 1
        this.activeNavigationSequence = this.navigationSequence
        this.semanticDriver?.invalidateDocument()
        this.stoppedNavigationSequence = null
      }
      if (isIndependentNavigation)
        this.state.error = null
      if (!this.state.error) {
        this.state.status = 'loading'
        this.state.pendingUrl = browserNavigationTarget(url)
        // Chromium 可能先发 did-stop-loading，再把这次未提交的导航转为下载。
        this.#provisional = this.state.pendingUrl
          ? { sequence: this.navigationSequence, url: this.state.pendingUrl, previousUrl: this.state.url }
          : undefined
      }
      this.refreshPageState()
      this.publish()
    })
    this.#listen(page, 'did-redirect-navigation', (_event, url: string, isInPlace: boolean, isMainFrame: boolean) => {
      if (!isMainFrame || isInPlace || this.state.status !== 'loading')
        return
      const target = browserNavigationTarget(url)
      if (target) {
        if (URL.parse(url)?.origin !== URL.parse(this.state.url)?.origin)
          this.passwordGrant.revoke()
        this.certificates.start()
        this.state.pendingUrl = target
        this.publish()
      }
    })
    this.#listen(page, 'dom-ready', () => {
      if (this.mainFrameCommitSequence === this.navigationSequence)
        this.documentReadySequence = this.navigationSequence
    })
    this.#listen(page, 'did-stop-loading', () => {
      this.certificates.cancel()
      this.removeBootstrapHistory()
      const isPreparingInitialNavigation = this.state.status === 'loading'
        && this.state.url === 'about:blank'
      if (
        !isPreparingInitialNavigation
        && (!this.state.error || this.state.error.code === 'BROWSER_PERMISSION_DENIED')
      ) {
        this.state.status = this.state.url === 'about:blank' ? 'idle' : 'ready'
      }
      if (!isPreparingInitialNavigation)
        this.activeNavigationSequence = null
      this.refreshPageState()
      this.publish()
    })
    this.#listen(page, 'page-favicon-updated', (_event, urls: string[]) => {
      const manual = this.state.controller === 'human' && this.state.workState !== 'working'
      this.#favicon?.update(manual ? urls : urls.filter(url => url.startsWith('data:')))
    })
    this.#listen(page, 'page-title-updated', (_event, title: string) => {
      this.state.title = title.slice(0, 512)
      this.publish()
    })
    const updateNavigation = (_event: unknown, url: string) => {
      const normalizedUrl = normalizeBrowserUrl(url)
      if (!normalizedUrl)
        return
      this.mainFrameCommitSequence = this.navigationSequence
      delete this.state.pendingUrl
      this.refreshPageState()
      this.state.url = normalizedUrl
      if (this.state.error?.code === 'BROWSER_PAGE_FAILED') {
        this.state.error = null
        this.state.status = 'loading'
      }
      this.publish()
    }
    this.#listen(page, 'did-navigate', (event, url: string) => {
      if (normalizeBrowserUrl(url)) {
        this.hasFormDraft = false
        this.certificates.commit(url)
        if (this.certificateException || URL.parse(url)?.origin !== URL.parse(this.state.url)?.origin)
          this.passwordGrant.revoke()
        this.#provisional = undefined
        this.interactions.committed()
        this.semanticDriver?.didCommitNavigation()
        this.#favicon?.reset()
      }
      updateNavigation(event, url)
    })
    this.#listen(
      page,
      'did-frame-navigate',
      (
        _event: unknown,
        _url: string,
        _httpResponseCode: number,
        _httpStatusText: string,
        isMainFrame: boolean,
      ) => {
        if (isMainFrame)
          return
        this.semanticDriver?.invalidateChildFrames()
        this.publish()
      },
    )
    this.#listen(
      page,
      'did-navigate-in-page',
      (_event: unknown, url: string, isMainFrame: boolean) => {
        if (!isMainFrame) {
          this.semanticDriver?.invalidateChildFrames()
          this.publish()
          return
        }
        this.certificates.cancel()
        const previousUrl = this.state.url
        const nextUrl = normalizeBrowserUrl(url)
        if (previousUrl !== nextUrl) {
          this.cancelPasswordRequest()
          this.locationRevision += 1
        }
        if (!nextUrl || !sameDocumentPath(previousUrl, nextUrl)) {
          this.invalidateElementReferences()
          this.semanticDriver?.invalidateDocument()
        }
        updateNavigation(_event, url)
      },
    )
    const blockUnsafeNavigation = (event: { preventDefault: () => void }, url: string) => {
      if (this.#connection?.disposed) {
        event.preventDefault()
        return
      }
      if (normalizeBrowserUrl(url))
        return
      event.preventDefault()
      this.state.error = {
        code: 'BROWSER_NAVIGATION_BLOCKED',
        message: 'Browser navigation only supports HTTP, HTTPS, and authorized local files',
        reason: 'UNSUPPORTED_PROTOCOL',
      }
      this.state.status = 'error'
      this.publish()
    }
    this.#listen(page, 'will-navigate', (event: { preventDefault: () => void }, url: string) => {
      if (!this.#connection?.disposed && this.interactions.external(url)) {
        event.preventDefault()
        return
      }
      blockUnsafeNavigation(event, url)
    }, true)
    this.#listen(page, 'will-redirect', blockUnsafeNavigation, true)
    this.#listen(
      page,
      'did-fail-load',
      (
        _event,
        errorCode: number,
        errorDescription: string,
        validatedUrl: string,
        isMainFrame: boolean,
      ) => {
        if (!isMainFrame || errorCode === -3)
          return
        if (this.isDownloadNavigation(this.navigationSequence) && this.#provisional?.download?.includes(validatedUrl))
          return
        if (this.state.error?.code === 'BROWSER_CERTIFICATE_ERROR')
          return
        const failedUrl = normalizeBrowserUrl(validatedUrl)
        const expectedUrl = this.state.pendingUrl ?? this.state.url
        if (failedUrl && expectedUrl !== 'about:blank' && expectedUrl !== failedUrl)
          return
        this.certificates.cancel()
        this.state.error = {
          code: 'BROWSER_PAGE_FAILED',
          message: errorDescription.slice(0, 1_024),
        }
        this.state.status = 'error'
        this.state.url = failedUrl ?? this.state.url
        this.publish()
      },
    )
    this.#listen(page, 'render-process-gone', () => {
      this.certificates.cancel()
      this.diagnostics.reset()
      this.semanticDriver?.invalidateDocument()
      this.state.error = {
        code: 'BROWSER_PAGE_CRASHED',
        message: 'Browser page renderer exited',
      }
      this.state.status = 'error'
      this.publish()
      this.#options.onGuestChanged('crashed')
    })
    this.#listen(page, 'unresponsive', () => {
      this.certificates.cancel()
      this.state.error = {
        code: 'BROWSER_PAGE_UNRESPONSIVE',
        message: 'Browser page is not responding',
      }
      this.state.status = 'error'
      this.publish()
    })
    this.#listen(page, 'responsive', () => {
      if (this.state.error?.code !== 'BROWSER_PAGE_UNRESPONSIVE')
        return
      this.state.error = null
      this.state.status = 'ready'
      this.refreshPageState()
      this.publish()
    })
    this.#listen(page, 'destroyed', () => {
      this.#destroyedPages.add(page)
      if (closeChild)
        return closeChild()
      if (this.page === page)
        this.releasePage(new BrowserHostError('BROWSER_PAGE_CRASHED', 'Browser guest was detached from the Desktop renderer'))
    })
  }

  #listen<Args extends unknown[]>(
    page: BrowserPage | BrowserPage['debugger'],
    event: string,
    listener: (...args: Args) => void,
    retainDuringCleanup = false,
  ): void {
    const emitter = page as Pick<EventEmitter, 'on' | 'off'>
    emitter.on(event, listener)
    const listeners = retainDuringCleanup ? this.#securityListeners : this.#listeners
    listeners.push(() => emitter.off(event, listener))
  }

  removeBootstrapHistory(): void {
    if (!this.shouldClearBootstrapHistory)
      return
    const page = this.page
    if (!page || page.isDestroyed())
      return
    const history = page.navigationHistory
    const firstEntry = history.getEntryAtIndex(0)
    if (!firstEntry)
      return
    if (firstEntry.url !== 'about:blank') {
      this.shouldClearBootstrapHistory = false
      return
    }
    if (history.getActiveIndex() > 0 && history.removeEntryAtIndex(0))
      this.shouldClearBootstrapHistory = false
  }

  refreshPageState(): void {
    const page = this.page
    if (!page || page.isDestroyed())
      return
    this.state.canGoBack = page.navigationHistory.canGoBack()
    this.state.canGoForward = page.navigationHistory.canGoForward()
    this.state.title = page.getTitle().slice(0, 512)
    this.state.zoomFactor = page.getZoomFactor()
    const pageUrl = page.getURL()
    const normalizedPageUrl = normalizeBrowserUrl(pageUrl)
    if (normalizedPageUrl)
      this.state.url = normalizedPageUrl
  }

  releasePage(reason: Error = new BrowserHostError('BROWSER_PAGE_FAILED', 'Browser guest was released')): void {
    this.passwordGrant.revoke()
    this.cancelPasswordRequest()
    this.#connection?.dispose(reason)
  }

  #destroyPage(page: BrowserPage, reason: Error): Promise<void> {
    const error: DesktopBrowserError = {
      code: reason instanceof BrowserHostError
        ? DESKTOP_BROWSER_ERROR_CODES.find(code => code === reason.code) ?? 'BROWSER_PAGE_FAILED'
        : 'BROWSER_PAGE_FAILED',
      message: reason.message,
    }
    const pendingUrl = this.state.pendingUrl
    let resolve!: () => void
    const destroyed = new Promise<void>((resolveDestroyed) => {
      resolve = resolveDestroyed
    })
    this.#drained = destroyed
    this.#cleanupResult = new Promise<void>((resolveCleanup, rejectCleanup) => {
      const timer = setTimeout(() => {
        rejectCleanup(new BrowserHostError(
          'BROWSER_PAGE_UNRESPONSIVE',
          'Browser guest destruction could not be confirmed; the page remains quarantined',
        ))
      }, this.#options.cleanupTimeoutMs ?? 5_000)
      void destroyed.then(() => {
        clearTimeout(timer)
        resolveCleanup()
      })
    })
    void this.#cleanupResult.catch(this.#options.onActivityError)
    let confirmed = false
    const onDestroyed = () => {
      if (confirmed)
        return
      confirmed = true
      this.#destroyedPages.add(page)
      page.off('destroyed', onDestroyed)
      this.#releaseSecurity()
      resolve()
      if (this.page === page) {
        this.page = null
        this.#connection = null
        this.#cleanupResult = null
        this.pageReady.reject(reason)
        this.pageReady = createBrowserPageDeferred()
        this.shouldClearBootstrapHistory = true
        this.activeNavigationSequence = null
        this.navigationSequence += 1
        this.mainFrameCommitSequence = null
        this.documentReadySequence = null
        if (this.#options.isCurrent()) {
          this.state.canGoBack = false
          this.state.canGoForward = false
          this.state.error = { ...error }
          this.state.pageId = this.#options.createId()
          this.state.status = 'error'
          if (this.state.url === 'about:blank' && pendingUrl)
            this.state.url = pendingUrl
          this.publish()
          this.#options.onGuestChanged('detached')
        }
      }
    }
    page.on('destroyed', onDestroyed)
    this.securityPolicy?.quarantine()
    this.#releaseResources()
    if (this.#options.isCurrent()) {
      this.state.error = { ...error }
      this.state.status = 'error'
      this.publish()
    }
    if (page.isDestroyed() || this.#destroyedPages.has(page)) {
      onDestroyed()
      return destroyed
    }
    try {
      page.stop()
    }
    catch {}
    try {
      page.close({ waitForBeforeUnload: false })
    }
    catch {}
    if (page.isDestroyed())
      onDestroyed()
    return destroyed
  }

  #releaseResources(): void {
    this.dialogs?.dispose()
    this.dialogs = undefined
    this.passwordGrant.revoke()
    delete this.state.devToolsOpen
    this.diagnostics.setRecording(false)
    this.certificates.dispose()
    this.networkAuthorization.dispose()
    this.#provisional = undefined
    this.interactions.committed()
    this.#favicon?.dispose()
    this.#favicon = undefined
    delete this.state.favicon
    this.invalidateElementReferences()
    this.elementPicker?.dispose()
    this.elementPicker = null
    this.#activity?.dispose()
    this.#activity = null
    try {
      this.semanticDriver?.dispose()
    }
    catch {}
    this.feedback = null
    this.semanticDriver = null
    for (const removeListener of this.#listeners) {
      try {
        removeListener()
      }
      catch {}
    }
    this.#listeners = []
  }

  #releaseSecurity(): void {
    try {
      this.securityPolicy?.dispose()
    }
    catch {}
    this.securityPolicy = null
    for (const removeListener of this.#securityListeners) {
      try {
        removeListener()
      }
      catch {}
    }
    this.#securityListeners = []
  }

  get attached(): boolean {
    return !!this.page && !this.page.isDestroyed() && !!this.#connection && !this.#connection.disposed
  }

  requirePage(): BrowserPage {
    const page = this.page
    if (!page || !this.attached) {
      throw new BrowserHostError(
        'BROWSER_PAGE_FAILED',
        'Browser guest is not attached',
      )
    }
    return page
  }
}

function sameDocumentPath(left: string, right: string): boolean {
  try {
    const a = new URL(left)
    const b = new URL(right)
    return a.origin === b.origin && a.pathname === b.pathname
  }
  catch {
    return left === right
  }
}

function normalizeBrowserUrl(rawUrl: string): string | null {
  try {
    const url = new URL(rawUrl)
    if (!['file:', 'http:', 'https:'].includes(url.protocol))
      return null
    return url.toString()
  }
  catch {
    return null
  }
}

export function snapshot(state: BrowserSessionState): DesktopBrowserState {
  return {
    ...state,
    documentVersion: state.documentVersion ?? 0,
    error: state.error ? { ...state.error } : null,
    security: state.certificate && (state.certificate.status === 'pending' || state.certificate.info.origin === URL.parse(state.url)?.origin)
      ? { kind: 'certificate-error', origin: state.certificate.info.origin }
      : projectSecurityState(state.url, state.error?.code),
  }
}

function projectSecurityState(
  rawUrl: string,
  errorCode: BrowserErrorCode | undefined,
): DesktopBrowserState['security'] {
  if (rawUrl === 'about:blank')
    return { kind: 'blank', origin: null }
  const url = new URL(rawUrl)
  const origin = url.origin
  if (errorCode === 'BROWSER_CERTIFICATE_ERROR')
    return { kind: 'certificate-error', origin }
  if (url.protocol === 'file:')
    return { kind: 'local', origin: 'file://' }
  if (isLoopbackBrowserUrl(rawUrl))
    return { kind: 'local', origin }
  return {
    kind: url.protocol === 'https:' ? 'secure' : 'insecure',
    origin,
  }
}

function createBrowserPageDeferred(): BrowserPageDeferred {
  let reject!: (error: Error) => void
  let resolve!: (page: BrowserPage) => void
  const promise = new Promise<BrowserPage>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  void promise.catch(() => {})
  return { promise, reject, resolve }
}
