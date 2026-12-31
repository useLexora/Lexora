import type { BrowserWindow, ContextMenuParams, DownloadItem, Event as ElectronEvent, HandlerDetails, WebContents, WebPreferences, WindowOpenHandlerResponse } from 'electron'
import type {
  BrowserAcquireControlParams,
  BrowserAction,
  BrowserActionReceipt,
  BrowserActParams,
  BrowserControlLease,
  BrowserObservation,
  BrowserObserveParams,
  BrowserPageOwner,
  BrowserReadContent,
  BrowserReadParams,
  BrowserReleaseControlParams,
  BrowserValidateActionParams,
  BrowserWaitOutcome,
  BrowserWaitSpec,
} from '../../../shared/browser'
import type {
  DesktopBrowserCertificateResponse,
  DesktopBrowserChildTab,
  DesktopBrowserGuestDescriptor,
  DesktopBrowserPageIdentity,
  DesktopBrowserProfileMode,
  DesktopBrowserSetSurfaceInput,
  DesktopBrowserState,
} from '../../../shared/browser/browserDesktopApi'
import type { BrowserDownloadAction } from '../../../shared/browser/browserDownloads'
import type { BrowserInteractionHandler } from '../../../shared/browser/browserInteraction'
import type { BrowserFindInput, BrowserFindResult, BrowserPageCommand } from '../../../shared/browser/browserPageTools'
import type { BrowserPasswordAnswer } from '../../../shared/browser/browserPasswords'
import type { BrowserLocateElementInput, BrowserPickResult } from '../../../shared/browser/browserSelection'
import type { BrowserActionOutcome, BrowserTabSummary } from '../../../shared/browser/results'
import type { BrowserWorkspaceParams } from '../../../shared/browser/session'
import type { NetworkAuthorizer } from '../../../shared/network/networkAuthorization'
import type { BrowserDownloadCaller, BrowserDownloadRetryTarget } from './BrowserDownloads'
import type { BrowserHostChange, BrowserHostFact } from './BrowserHostEvents'
import type { BrowserPage } from './BrowserPageSession'
import type { BrowserPasswords } from './BrowserPasswords'
import type { BrowserLocalFileGrant } from './BrowserSecurityPolicy'
import type { BrowserSessionTeardownReason } from './BrowserSessionRegistry'
import type { BrowserRuntimeOptions } from './runtime/BrowserRuntime'
import type { SemanticBrowserDriver, SemanticBrowserScreenshot, SemanticBrowserScreenshotReference } from './SemanticBrowserDriver'
import { randomUUID } from 'node:crypto'
import { BROWSER_WAIT_DEFAULT_QUIET_MS, browserAgentTabId, getBrowserActionRef } from '../../../shared/browser'
import { INCOGNITO_TAB_PREFIX } from '../../../shared/browser/browserDesktopApi'
import { isBrowserDiagnosticMode } from '../../../shared/browser/reading'
import { sameBrowserExecution } from '../../../shared/browser/session'
import { Emitter } from '../../../shared/events/Emitter'
import { copyEventSnapshot } from '../../../shared/events/eventSnapshot'
import { assertBrowserTargets, dialogObservation, executeBrowserBatch, settleBrowserReceipt } from './browserActionExecution'
import { BrowserDownloads } from './BrowserDownloads'
import { BrowserHostError } from './BrowserHostError'
import { BrowserNavigation } from './BrowserNavigation'
import { BrowserOperationGuard } from './BrowserOperationGuard'
import { BrowserPageSession, snapshot } from './BrowserPageSession'
import { projectBrowserTab, projectUserTab } from './browserRuntimeProjection'
import { browserNavigationTarget, browserPagePreferences } from './BrowserSecurityPolicy'
import {
  BrowserSessionRegistry,
  BrowserSessionRegistryError,
} from './BrowserSessionRegistry'
import { BrowserRuntime } from './runtime/BrowserRuntime'
import { assertSourceAllowed, BrowserTaskBindings, workspaceKey } from './runtime/BrowserTaskBindings'
import {
  SemanticBrowserDriverError,
} from './SemanticBrowserDriver'

export { BrowserHostError } from './BrowserHostError'
const BROWSER_GUEST_ATTACH_TIMEOUT_MS = 10_000
const BROWSER_NAVIGATION_SETTLE_TIMEOUT_MS = 15_000
const BROWSER_REQUEST_DRAIN_TIMEOUT_MS = 500
const BROWSER_ACTION_NAVIGATION_DETECTION_MS = 50
const BROWSER_WAIT_STATE_INTERVAL_MS = 50
const BROWSER_WAIT_PROBE_INTERVAL_MS = 150

interface BrowserHostOptions extends BrowserRuntimeOptions {
  passwords?: BrowserPasswords
  isContextSurface?: (sessionId: string) => boolean
  onHumanInput?: (sessionId: string) => void
  onPageShortcut?: (state: DesktopBrowserState, command: BrowserPageCommand) => void
  onPageMenu?: (state: DesktopBrowserState, params: ContextMenuParams) => void
  isDetachedSurface?: (sessionId: string) => boolean
  getFreezeDelay?: (visible: boolean) => number | null
  onActivityError?: () => void
  getDefaultZoomFactor?: () => number
  operations?: BrowserOperationGuard
  createId?: () => string
  createPage?: (descriptor: DesktopBrowserGuestDescriptor, contents?: WebContents) => BrowserPage
  onChildTabOpened?: (child: DesktopBrowserChildTab) => void
  onChildTabClosed?: (page: DesktopBrowserPageIdentity) => void
  downloads?: BrowserDownloads
  openExternal?: (url: string, source: DesktopBrowserPageIdentity) => void
  requestGuestAttachment?: () => void
  revokeSession?: (sessionId: string) => void
  window?: BrowserWindow
}

type BrowserWaitAction = Extract<BrowserAction, { kind: 'wait' }>
type BrowserWaitRequest = BrowserWaitAction | BrowserWaitSpec

export interface BrowserScreenshotReadInput extends SemanticBrowserScreenshotReference {
  owner?: BrowserPageOwner
  pageId: string
  sessionId: string
}

export interface BrowserHostActionResult {
  actionKind: BrowserAction['kind']
  receipt: BrowserActionReceipt
  outcome?: BrowserActionOutcome
  observation: BrowserObservation
  state: DesktopBrowserState
}

export interface BrowserPageScreenshot {
  bytes: Uint8Array
  title: string
}

export const BROWSER_DEFAULT_PARTITION = 'persist:buddy-browser-default-v1'

export class BrowserHost {
  readonly #changes = new Emitter<BrowserHostChange>(() => console.error('BROWSER_OBSERVER_FAILED'))
  readonly onDidChange = this.#changes.event
  #revision = 0
  readonly #isContextSurface: (sessionId: string) => boolean
  readonly #onHumanInput: BrowserHostOptions['onHumanInput']
  readonly #onPageShortcut: BrowserHostOptions['onPageShortcut']
  readonly #onPageMenu: BrowserHostOptions['onPageMenu']
  readonly #isDetachedSurface: (sessionId: string) => boolean
  readonly #getFreezeDelay: (visible: boolean) => number | null
  readonly #onActivityError: () => void
  readonly #getDefaultZoomFactor: () => number
  readonly #operations: BrowserOperationGuard
  readonly #passwords?: BrowserPasswords
  readonly #createId: () => string
  readonly downloads: BrowserDownloads
  readonly #createPage: BrowserHostOptions['createPage']
  readonly #onChildTabOpened: BrowserHostOptions['onChildTabOpened']
  readonly #onChildTabClosed: BrowserHostOptions['onChildTabClosed']
  readonly #openExternal: BrowserHostOptions['openExternal']
  readonly #childSources = new WeakMap<BrowserPageSession, DesktopBrowserPageIdentity>()
  readonly #turns = new BrowserTaskBindings()
  readonly runtime: BrowserRuntime
  readonly #evictedConversationIds = new Set<string>()
  readonly #navigation: BrowserNavigation
  readonly #requestGuestAttachment: () => void
  readonly #revokeSession: (sessionId: string) => void
  readonly #sessions: BrowserSessionRegistry<BrowserPageSession>
  readonly #window: BrowserWindow | undefined
  readonly #windowClosedListener: () => void
  readonly #willAttachWebviewListener: (
    event: ElectronEvent,
    webPreferences: WebPreferences,
    params: Record<string, string>,
  ) => void

  readonly #cancelledSessions = new WeakSet<BrowserPageSession>()
  readonly #cleanup = new Set<Promise<void>>()
  #disposed = false
  #drained: Promise<void> = Promise.resolve()
  constructor(options: BrowserHostOptions) {
    this.#isContextSurface = options.isContextSurface ?? (() => false)
    this.#onHumanInput = options.onHumanInput
    this.#onPageShortcut = options.onPageShortcut
    this.#onPageMenu = options.onPageMenu
    this.#isDetachedSurface = options.isDetachedSurface ?? (() => false)
    this.#getFreezeDelay = options.getFreezeDelay ?? (() => null)
    this.#onActivityError = options.onActivityError ?? (() => {})
    this.#operations = options.operations ?? new BrowserOperationGuard()
    this.#passwords = options.passwords
    this.#getDefaultZoomFactor = options.getDefaultZoomFactor ?? (() => 1)
    this.#createId = options.createId ?? randomUUID
    this.#createPage = options.createPage
    this.downloads = options.downloads ?? new BrowserDownloads()
    this.#onChildTabOpened = options.onChildTabOpened
    this.#onChildTabClosed = options.onChildTabClosed
    this.#openExternal = options.openExternal
    this.#requestGuestAttachment = options.requestGuestAttachment ?? (() => {})
    this.#revokeSession = options.revokeSession ?? (() => {})
    this.#sessions = new BrowserSessionRegistry({
      externalUsage: () => this.runtime.externalUsage,
      createId: this.#createId,
      maxSessions: options.maxSessions ?? 16,
    })
    this.runtime = new BrowserRuntime(this, this.#turns, this.#operations, options)
    this.#navigation = new BrowserNavigation({
      sessions: this.#sessions,
      operations: this.#operations,
      requireSession: id => this.#requireSession(id),
      restorePage: (session) => {
        if (session.page || !this.#createPage || session.state.status !== 'error')
          return
        if (session.state.background || session.state.controller !== 'human')
          throw new BrowserHostError('BROWSER_TAB_GONE', 'Browser page is no longer available')
        session.attach(this.#createPage(session.descriptor))
      },
      waitForPage: session => this.#waitForPage(session),
      assertCurrentPage: (session, pageId, operation) => this.#assertCurrentPage(session, pageId, operation),
      notFound: id => this.#sessionNotFound(id),
      onDidChange: this.onDidChange,
      recordTiming: (session, phase, startedAt) => this.#recordTiming(session, phase, startedAt),
    })
    this.#window = options.window
    this.#windowClosedListener = () => this.dispose()
    this.#willAttachWebviewListener = (event, webPreferences, params) => {
      this.#configureGuestAttachment(event, webPreferences, params)
    }
    this.#window?.once('closed', this.#windowClosedListener)
    this.#window?.webContents.on('will-attach-webview', this.#willAttachWebviewListener)
  }

  get hasSessionCapacity() {
    return this.#sessions.hasCapacity
  }

  get isDisposed(): boolean {
    return this.#disposed
  }

  get snapshot() {
    return copyEventSnapshot({ revision: this.#revision, disposed: this.#disposed, sessions: this.#sessions.values().map(session => snapshot(session.state)), guests: this.#sessions.values().map(session => ({ ...session.descriptor, attached: session.attached })) })
  }

  hasAgentControl(): boolean {
    return this.#sessions.values().some(session => session.state.controller === 'agent')
  }

  async updateActivity(): Promise<void> {
    await Promise.all(this.#sessions.values().map(session => session.updateActivity()))
  }

  async findInPage(input: BrowserFindInput): Promise<BrowserFindResult | null> {
    const session = this.#requireSession(input.sessionId)
    this.#assertCurrentPage(session, input.pageId, 'before finding text')
    if (input.documentVersion !== session.documentVersion)
      throw new BrowserHostError('BROWSER_TARGET_STALE', 'Browser document changed')
    const page = session.requirePage()
    const finder = session.pageFind
    if (input.action === 'dismiss' || input.action === 'close') {
      const restoreFocus = finder.active && input.action === 'close' && session.state.visible && session.state.controller === 'human'
      finder.stop(page)
      if (restoreFocus)
        page.focus()
      return null
    }
    this.#operations.assertCanMutate()
    if (!session.state.visible || session.state.status !== 'ready' || session.agentActionDepth > 0)
      throw new BrowserHostError('BROWSER_TARGET_STALE', 'Find requires a visible browser document')
    if (input.action === 'open') {
      this.#acceptHumanPageInput(session)
      session.markActive()
      finder.start(input.documentVersion)
      return null
    }
    if (!finder.isCurrent(input.documentVersion) || session.state.controller !== 'human' || session.state.workState === 'working')
      throw new BrowserHostError('BROWSER_CONTROL_REQUIRED', 'Browser find session ended')
    session.markActive()
    if ('text' in input)
      return finder.search(page, input, () => session.resumePage())
    finder.stop(page, true)
    return null
  }

  setDevToolsOpen(sessionId: string, pageId: string, open: boolean): void {
    this.#operations.assertCanMutate()
    const session = this.#requireSession(sessionId)
    this.#assertCurrentPage(session, pageId, 'before toggling developer tools')
    const page = session.requirePage()
    if (page.isDevToolsOpened() === open)
      return
    if (!open) {
      page.closeDevTools()
      return
    }
    if (!session.state.visible || this.#isDetachedSurface(sessionId))
      throw new BrowserHostError('BROWSER_TARGET_STALE', 'Developer tools require a visible workbench page')
    page.openDevTools({ mode: 'detach' })
  }

  async setZoomFactor(sessionId: string, factor: number | null): Promise<DesktopBrowserState> {
    this.#operations.assertCanMutate()
    const session = this.#requireSession(sessionId)
    await this.#waitForPage(session)
    this.#requireSession(sessionId)
    return session.setZoomFactor(factor)
  }

  async pickElement(sessionId: string, requestId: string): Promise<BrowserPickResult> {
    this.#operations.assertCanMutate()
    const session = this.#requireSession(sessionId)
    if (this.#isDetachedSurface(sessionId))
      return { status: 'unavailable' }
    const result = await session.pickElement(requestId)
    if (result.status === 'selected' && (this.#isDetachedSurface(sessionId) || this.#sessions.get(sessionId) !== session || session.documentVersion !== result.source.documentVersion))
      return { status: 'cancelled' }
    return result
  }

  cancelElementPick(sessionId: string, requestId: string): void {
    this.#sessions.get(sessionId)?.cancelElementPick(requestId)
  }

  async locateElement(input: BrowserLocateElementInput): Promise<boolean> {
    const id = input.source.sessionId
    const session = this.#sessions.get(id)
    if (!session || this.#isDetachedSurface(id))
      return false
    return session.locateElement(input, () => this.#sessions.get(id) === session && !this.#isDetachedSurface(id))
  }

  ensureSession(conversationId: string | null, tabId?: string, manualTaskId?: string): DesktopBrowserState {
    if (tabId?.startsWith('agent:')) {
      const session = this.#sessions.getByTab(conversationId, tabId)
      if (!session)
        throw this.#sessionNotFound(tabId)
      return snapshot(session.state)
    }
    const privateTab = conversationId === null && tabId?.startsWith(INCOGNITO_TAB_PREFIX)
    if (manualTaskId && conversationId && manualTaskId !== conversationId)
      throw new BrowserHostError('BROWSER_CONTROL_REQUIRED', 'Browser task does not match')
    return this.#ensureSession(conversationId, privateTab ? 'incognito' : 'default', tabId, undefined, { manualTaskId })
  }

  manualTabTask(sessionId: string) {
    return this.#requireSession(sessionId).manualTaskId
  }

  setManualTabTask(sessionId: string, conversationId: string) {
    const session = this.#sessions.get(sessionId)
    if (!session)
      return
    if (session.state.owner || session.state.conversationId !== null || (session.manualTaskId && session.manualTaskId !== conversationId)
      || (session.manualClaim && session.manualClaim.conversationId !== conversationId)) {
      throw new BrowserHostError('BROWSER_CONTROL_REQUIRED', 'Browser tab already belongs to another task')
    }
    session.manualTaskId = conversationId
  }

  #canClaim(session: BrowserPageSession, conversationId: string) {
    const { state, page } = session
    const task = state.conversationId ?? session.manualTaskId
    return !session.owner && (!task || task === conversationId)
      && !state.workState && state.controller === 'human' && !session.pendingRequests.size
      && state.profileMode === 'default' && state.status === 'ready' && !state.error
      && /^https?:/.test(state.url) && !!page && !page.isDestroyed()
      && !this.#isDetachedSurface(state.sessionId) && !this.#isContextSurface(state.sessionId)
  }

  listUserTabs(conversationId: string) {
    this.#assertActive()
    return this.#sessions.values().filter(session => this.#canClaim(session, conversationId)).map(projectUserTab)
  }

  releaseUserTabs() {
    for (const session of this.#sessions.values()) {
      if (session.manualClaim) {
        this.#endWork(session)
      }
      else if (session.creator === 'user' && !session.state.workState && session.state.controller === 'human' && session.state.profileMode === 'default') {
        // Invalidate even a candidate still waiting at Core approval, without taking control.
        session.advanceControlEpoch()
        this.#publish(session)
      }
    }
  }

  #claim({ conversationId, owner, tabId, target }: Extract<BrowserWorkspaceParams, { action: 'claim' }>, originalTabId?: string): BrowserTabSummary {
    this.#operations.assertCanMutate()
    const session = this.#sessions.get(target.sessionId)
    if (!session || session.tabId !== (originalTabId ?? tabId) || session.state.pageId !== target.pageId)
      throw new BrowserHostError('BROWSER_TAB_GONE', 'User tab unavailable')
    if (session.state.workState === 'user_controlled')
      throw new BrowserHostError('BROWSER_USER_CONTROLLED', 'Return control before continuing')
    if (session.documentVersion !== target.documentVersion || session.locationRevision !== target.locationRevision
      || session.state.controlEpoch !== target.controlEpoch || !this.#canClaim(session, conversationId)) {
      throw new BrowserHostError('BROWSER_TARGET_STALE', 'User tab changed')
    }
    this.#advanceControlEpoch(session)
    session.cancelElementPick()
    session.semanticDriver?.invalidateDocument()
    session.manualClaim = { conversationId, owner: { ...owner, tabId } }
    session.networkAuthorization.requireAgentAuthorization()
    this.#authorizeTurn(session)
    this.#markWorking(session)
    return projectBrowserTab(session.state, tabId)
  }

  workspace(input: BrowserWorkspaceParams, authorize?: NetworkAuthorizer, originalTabId?: string): BrowserTabSummary[] {
    this.#assertActive()
    const { conversationId, owner, action } = input
    const key = workspaceKey(conversationId, owner)
    if (action === 'finish') {
      if (this.#turns.finish(conversationId, owner)) {
        for (const session of this.#sessions.values()) {
          if (session.conversationId === conversationId && sameBrowserExecution(session.owner, owner))
            this.#finishWork(session)
        }
      }
      return []
    }
    if (action === 'begin') {
      this.#operations.assertCanMutate()
      this.#turns.begin(input, authorize)
    }
    const turn = this.#turns.require(conversationId, owner)
    const { allowUserTabs } = turn
    if (action === 'discover' || action === 'claim')
      assertSourceAllowed(turn, 'builtin')
    if (action === 'show' || action === 'release') {
      const binding = { ...owner, tabId: input.tabId }
      const session = this.#findTab(conversationId, binding)
      if (!session)
        throw new BrowserHostError('BROWSER_TAB_GONE', 'Browser tab unavailable')
      this.assertOwner(session.state.sessionId, binding)
      if (action === 'release') {
        if (!session.manualClaim)
          throw new BrowserHostError('BROWSER_CONTROL_REQUIRED', 'Only attached user tabs can be returned')
        this.#endWork(session)
      }
      else {
        this.revealAgentPage(session.state)
      }
      return []
    }
    if (action === 'claim') {
      if (!allowUserTabs)
        throw new BrowserHostError('BROWSER_CONTROL_REQUIRED', 'User tabs require an interactive task')
      if (input.referenceId && !originalTabId)
        throw new BrowserHostError('BROWSER_TARGET_STALE', 'Missing browser page reference')
      return [this.#claim(input, originalTabId)]
    }
    const tabs: BrowserTabSummary[] = []
    for (const session of this.#sessions.values()) {
      if (session.creator === 'user' && turn.blockedSources.has('builtin'))
        continue
      const { state, tabId, owner: previous } = session
      if (!previous) {
        if (allowUserTabs && this.#canClaim(session, conversationId))
          tabs.push(projectUserTab(session))
        else if (allowUserTabs && state.profileMode === 'default' && state.workState === 'user_controlled' && (state.conversationId ?? session.manualTaskId ?? conversationId) === conversationId)
          tabs.push(projectBrowserTab(state, tabId, 'user_controlled'))
        continue
      }
      if (session.conversationId !== conversationId)
        continue
      if (!previous.tabId || workspaceKey(conversationId, previous) !== key)
        tabs.push(projectBrowserTab(state, tabId, 'other_owner'))
      else if (!this.#canUse(session, owner))
        tabs.push(projectBrowserTab(state, tabId, 'unavailable'))
      else if (!sameBrowserExecution(previous, owner) && (session.pendingRequests.size || state.controller === 'agent'))
        tabs.push(projectBrowserTab(state, tabId, 'busy'))
      else
        tabs.push(projectBrowserTab(state, tabId))
    }
    return action === 'discover'
      ? tabs.filter(tab => 'target' in tab && (!input.tabId || input.tabId === tab.tabId))
      : tabs
  }

  #canUse(session: BrowserPageSession, owner: BrowserPageOwner) {
    if (!session.attached || session.state.profileMode !== 'default'
      || session.state.error?.code === 'BROWSER_PAGE_CRASHED' || session.state.error?.code === 'BROWSER_PAGE_UNRESPONSIVE') {
      return false
    }
    if (sameBrowserExecution(session.owner, owner))
      return !this.#cancelledSessions.has(session)
    return Boolean(owner.turn && /^https?:/.test(session.state.url) && session.state.status !== 'error')
  }

  #assertTurn(conversationId: string, owner: BrowserPageOwner): void {
    if (owner.turn)
      this.#turns.require(conversationId, owner)
  }

  #finishWork(session: BrowserPageSession) {
    if (session.temporary) {
      this.#sessions.remove(session.state.sessionId)
      return
    }
    if (session.state.background)
      this.#sessions.setProtected(session.state.sessionId, 'tab', true)
    this.#endWork(session)
  }

  invalidatePage(sessionId: string, pageId: string, controlEpoch?: number) {
    const session = this.#sessions.get(sessionId)
    if (session?.state.pageId === pageId && (controlEpoch === undefined || session.state.controlEpoch === controlEpoch))
      session.semanticDriver?.invalidateDocument()
  }

  releasePageBinding(sessionId: string, pageId: string, owner?: BrowserPageOwner) {
    this.assertOwner(sessionId, owner)
    const session = this.#requireSession(sessionId)
    this.#assertCurrentPage(session, pageId, 'before releasing the page')
    this.#endWork(session)
  }

  #endWork(session: BrowserPageSession) {
    this.runtime.revokeControl(session.state.sessionId)
    session.passwordGrant.revoke()
    session.dialogs?.clear()
    session.certificates.cancel()
    session.diagnostics.setRecording(false)
    session.networkAuthorization.endTurn()
    delete session.manualClaim
    void session.feedback?.clear('cursor')
    if (session.state.controller === 'agent')
      this.#returnHumanControl(session)
    session.semanticDriver?.invalidateDocument()
    if (session.state.workState === 'working') {
      delete session.state.workState
      this.#sessions.setProtected(session.state.sessionId, 'workspace', false)
      this.#publish(session)
    }
  }

  #markWorking(session: BrowserPageSession) {
    if (!session.owner?.turn || session.state.workState)
      return
    session.state.workState = 'working'
    this.#sessions.setProtected(session.state.sessionId, 'workspace', true)
    this.#publish(session)
  }

  ensureAgentSession(conversationId: string, owner: BrowserPageOwner): DesktopBrowserState {
    this.#assertTurn(conversationId, owner)
    const state = this.#ensureSession(conversationId, 'default', browserAgentTabId(owner.runId, owner.tabId), owner)
    this.assertOwner(state.sessionId, owner)
    return state
  }

  #findTab(conversationId: string, owner: BrowserPageOwner) {
    const agent = this.#sessions.getByTab(conversationId, browserAgentTabId(owner.runId, owner.tabId))
    if (agent || !owner.turn || !owner.tabId)
      return agent
    return this.#sessions.values().find(session => session.tabId === owner.tabId && session.manualClaim?.conversationId === conversationId
      && sameBrowserExecution(session.manualClaim.owner, owner))
  }

  findAgentSession(conversationId: string, owner: BrowserPageOwner): DesktopBrowserState | null {
    this.#assertActive()
    this.#assertTurn(conversationId, owner)
    const session = this.#findTab(conversationId, owner)
    if (!session || !this.#canUse(session, owner))
      return null
    if (session.manualClaim) {
      this.assertOwner(session.state.sessionId, owner)
      return session.runtimeState()
    }
    const expected = session.state.owner
    if (!expected || expected.tabId !== owner.tabId || workspaceKey(conversationId, expected) !== workspaceKey(conversationId, owner))
      return null
    if (!sameBrowserExecution(expected, owner)) {
      if (session.pendingRequests.size || session.state.controller === 'agent')
        throw new BrowserHostError('BROWSER_IN_USE', 'Previous browser operation is still settling')
      session.semanticDriver?.invalidateDocument()
      this.#cancelledSessions.delete(session)
      session.descriptor.owner = session.state.owner = { ...owner }
      this.#publish(session)
    }
    return this.getState(session.state.sessionId)
  }

  assertOwner(sessionId: string, owner?: BrowserPageOwner): void {
    const session = this.#requireSession(sessionId)
    if (owner && session.conversationId)
      this.#assertTurn(session.conversationId, owner)
    if (this.#cancelledSessions.has(session))
      throw new BrowserHostError('BROWSER_CONTROL_REQUIRED', 'Browser page belongs to another execution or was cancelled')
    session.assertOwner(owner)
    if (owner?.turn && session.state.profileMode !== 'default')
      throw new BrowserHostError('BROWSER_CONTROL_REQUIRED', 'Private tabs are not available to this task')
  }

  async cancelExecution(conversationId: string, owner: BrowserPageOwner): Promise<void> {
    const session = this.#findTab(conversationId, owner)
    if (!session)
      return
    if (!sameBrowserExecution(session.owner, owner) || session.owner?.tabId !== owner.tabId)
      throw new BrowserHostError('BROWSER_CONTROL_REQUIRED', 'Browser page belongs to another execution')
    if (!session.manualClaim)
      this.#cancelledSessions.add(session)
    if (session.manualClaim || session.state.workState === 'user_controlled') {
      this.#endWork(session)
      return
    }
    if (session.temporary)
      return this.close(session.state.sessionId)
    const drain = owner.turn && session.state.status === 'ready' && session.pendingRequests.size > 0
    this.stop(session.state.sessionId)
    if (!session.page)
      session.pageReady.reject(new BrowserHostError('BROWSER_CONTROL_REQUIRED', 'Browser execution was cancelled'))
    this.#endWork(session)
    if (drain) {
      const { pageId, controlEpoch } = session.state
      await Promise.race([Promise.all(session.pendingRequests), wait(BROWSER_REQUEST_DRAIN_TIMEOUT_MS)])
      if (!sameBrowserExecution(session.owner, owner) || !session.pendingRequests.size
        || session.state.pageId !== pageId || session.state.controlEpoch !== controlEpoch) {
        return
      }
    }
    await session.abortOperations(new BrowserHostError('BROWSER_CONTROL_REQUIRED', 'Browser execution was cancelled'))
  }

  async setProfileMode(
    sessionId: string,
    profileMode: DesktopBrowserProfileMode,
  ): Promise<DesktopBrowserState> {
    this.#operations.assertCanMutate()
    const current = this.#requireSession(sessionId)
    if (current.state.profileMode === profileMode)
      return snapshot(current.state)
    if (current.state.controller === 'agent' || current.state.workState === 'working')
      this.takeControl(sessionId)
    return this.#replaceSessionProfile(current, profileMode)
  }

  #ensureSession(
    conversationId: string | null,
    profileMode: DesktopBrowserProfileMode,
    tabId?: string,
    owner?: BrowserPageOwner,
    { child, previous, manualTaskId }: {
      manualTaskId?: string
      child?: { partition: string, contents?: WebContents }
      previous?: BrowserPageSession
    } = {},
  ): DesktopBrowserState {
    this.#operations.assertCanMutate()
    this.#assertActive()
    let wasCreated = false
    try {
      const session = this.#sessions.ensure(conversationId, ({ sessionId }) => {
        wasCreated = true
        const session = this.#createSession(conversationId, sessionId, profileMode, owner, child?.partition)
        if (!conversationId && manualTaskId)
          session.manualTaskId = manualTaskId
        return {
          session,
          teardown: reason => this.#teardownSession(session, reason),
        }
      }, tabId)
      if (wasCreated && !owner?.tabId && conversationId && this.#evictedConversationIds.delete(conversationId)) {
        session.state.error = {
          code: 'BROWSER_SESSION_EVICTED',
          message: 'Inactive browser session was released',
        }
        session.state.status = 'error'
      }
      if (wasCreated) {
        if (previous) {
          if (previous.retention === 'retained')
            this.#promote(session)
          session.manualTaskId = previous.manualTaskId
          if (previous.state.workState === 'user_controlled') {
            session.state.workState = 'user_controlled'
            this.#sessions.setProtected(session.state.sessionId, 'workspace', true)
          }
        }
        this.#emit({ kind: 'session', status: 'opened', state: snapshot(session.state) })
        try {
          const page = this.#createPage?.(session.descriptor, child?.contents)
          if (page) {
            const { pageId } = session.state
            session.attach(page, child ? () => this.#closeChild(session, pageId) : undefined)
          }
        }
        catch (error) {
          this.#sessions.remove(session.state.sessionId)
          throw error
        }
        this.#publish(session)
      }
      return snapshot(session.state)
    }
    catch (error) {
      if (error instanceof BrowserSessionRegistryError) {
        throw new BrowserHostError(
          error.code,
          'BROWSER_SESSION_LIMIT_REACHED',
        )
      }
      throw error
    }
  }

  #openChild(source: BrowserPageSession, details: HandlerDetails, agent: boolean): WindowOpenHandlerResponse {
    try {
      this.#operations.assertCanMutate()
      if (!this.#createPage || this.#sessions.get(source.state.sessionId) !== source)
        return source.interactions.blocked('popup-blocked')
      if (!this.#sessions.hasCapacity)
        return source.interactions.blocked('tab-limit')
      if (agent)
        return this.#openAgentTab(source, details.url)
      if (!this.#onChildTabOpened)
        return source.interactions.blocked('popup-blocked')
      const { sessionId, pageId, controlEpoch } = source.state
      const { partition } = source.descriptor
      return {
        action: 'allow',
        outlivesOpener: true,
        overrideBrowserWindowOptions: { webPreferences: browserPagePreferences(partition) },
        createWindow: (options) => {
          const { webContents } = options as { webContents?: WebContents }
          if (this.#sessions.get(sessionId) !== source || source.state.pageId !== pageId || source.state.controlEpoch !== controlEpoch) {
            webContents?.close()
            throw new BrowserHostError('BROWSER_TARGET_STALE', 'Opener changed')
          }
          const child = this.#createManualChild(source, details.url, details.disposition === 'background-tab', webContents)
          return child.requirePage() as WebContents
        },
      }
    }
    catch {
      return source.interactions.blocked('popup-blocked')
    }
  }

  #createManualChild(source: BrowserPageSession, url: string, background: boolean, contents?: WebContents): BrowserPageSession {
    const { sessionId, pageId, profileMode } = source.state
    const browserKey = profileMode === 'incognito' ? INCOGNITO_TAB_PREFIX + randomUUID() : randomUUID()
    const state = this.#ensureSession(null, profileMode, browserKey, undefined, { child: { partition: source.descriptor.partition, contents } })
    const child = this.#requireSession(state.sessionId)
    child.requirePage()
    child.manualTaskId = source.manualTaskId ?? source.state.conversationId ?? undefined
    this.#childSources.set(child, { sessionId, pageId })
    const target = browserNavigationTarget(url)
    if (target)
      child.interactions.activate(target, source.state.url)
    this.#onChildTabOpened?.({ source: { sessionId, pageId }, browserKey, state, background })
    return child
  }

  async openMenuLink(state: DesktopBrowserState, url: string): Promise<void> {
    this.#operations.assertCanMutate()
    const source = this.#requireSession(state.sessionId)
    this.#assertCurrentPage(source, state.pageId, 'before opening a link')
    const current = source.state
    const target = browserNavigationTarget(url)
    if (!target || target.length > 32_768 || !browserNavigationTarget(current.url) || !current.visible || current.controller !== 'human'
      || source.agentActionDepth > 0 || current.url !== state.url || current.status !== state.status
      || current.workState === 'working' || current.controlEpoch !== state.controlEpoch || source.documentVersion !== state.documentVersion
      || !this.#createPage || !this.#onChildTabOpened) {
      source.interactions.blocked('popup-blocked')
      return
    }
    if (!this.#sessions.hasCapacity) {
      source.interactions.blocked('tab-limit')
      return
    }
    const child = this.#createManualChild(source, target, false)
    await this.navigate(child.state.sessionId, target)
  }

  #openAgentTab(source: BrowserPageSession, url: string): WindowOpenHandlerResponse {
    const { owner, conversationId } = source
    if (!owner?.turn || !conversationId || !this.#turns.get(conversationId, owner)?.authorize)
      return source.interactions.blocked('popup-blocked')
    const tabId = `t${randomUUID().replaceAll('-', '').slice(0, 12)}`
    const childOwner = { ...owner, tabId }
    const { sessionId, controlEpoch } = this.ensureAgentSession(conversationId, childOwner)
    const child = this.#requireSession(sessionId)
    child.networkAuthorization.requireAgentAuthorization()
    this.#authorizeTurn(child)
    this.#markWorking(child)
    const assertCurrent = () => {
      this.assertOwner(sessionId, childOwner)
      if (child.state.controlEpoch !== controlEpoch || child.state.workState !== 'working')
        throw new BrowserHostError('BROWSER_CONTROL_REQUIRED', 'Browser tab control changed')
    }
    void this.navigate(sessionId, url, 'document-ready', assertCurrent).catch(() => {
      if (child.state.status === 'idle' && child.state.workState === 'working')
        this.#sessions.remove(sessionId)
    })
    source.interactions.opened(tabId)
    return { action: 'deny' }
  }

  #closeChild(child: BrowserPageSession, pageId: string) {
    const { sessionId } = child.state
    if (this.#sessions.get(sessionId) !== child || child.state.pageId !== pageId)
      return
    this.#sessions.remove(sessionId)
    this.#onChildTabClosed?.({ sessionId, pageId })
  }

  #downloadContext(session: BrowserPageSession) {
    const conversationId = session.conversationId ?? session.manualTaskId
    return {
      profileMode: session.state.profileMode,
      ...(session.state.profileMode === 'default' && conversationId ? { conversationId } : {}),
      pageUrl: session.state.url,
    }
  }

  #startDownload(session: BrowserPageSession, item: DownloadItem) {
    this.#operations.assertCanMutate()
    const parent = this.#childSources.get(session)
    if (parent && session.state.url === 'about:blank' && this.hasPage(parent)) {
      const parentSession = this.#sessions.get(parent.sessionId) ?? session
      this.downloads.start(parent.sessionId, item, this.#downloadContext(parentSession))
      const { pageId } = session.state
      item.once('done', () => {
        if (session.state.pageId === pageId && session.state.url === 'about:blank')
          this.#closeChild(session, pageId)
      })
      return
    }
    this.downloads.start(session.state.sessionId, item, this.#downloadContext(session))
  }

  getRuntimeState(sessionId: string, owner?: BrowserPageOwner): DesktopBrowserState {
    this.assertOwner(sessionId, owner)
    return this.#requireSession(sessionId).runtimeState()
  }

  hasPage({ sessionId, pageId }: DesktopBrowserPageIdentity): boolean {
    const session = this.#sessions.get(sessionId)
    return session?.state.pageId === pageId && session.attached
  }

  #promote(session: BrowserPageSession) {
    session.retain()
    if (!session.state.background)
      return
    delete session.state.background
    this.#sessions.setProtected(session.state.sessionId, 'tab', true)
  }

  revealAgentPage(input: DesktopBrowserPageIdentity): DesktopBrowserState {
    this.#operations.assertCanMutate()
    const session = this.#requireSession(input.sessionId)
    if (!session.state.owner || !this.hasPage(input))
      throw new BrowserHostError('BROWSER_TARGET_STALE', 'Browser page is no longer available')
    if (session.state.background) {
      this.#promote(session)
      this.#publish(session)
    }
    return this.getState(input.sessionId)
  }

  getState(sessionId: string): DesktopBrowserState {
    const session = this.#requireSession(sessionId)
    return { ...snapshot(session.state), documentVersion: session.documentVersion }
  }

  getStateForConversation(conversationId: string): DesktopBrowserState {
    const session = this.#sessions.getByConversation(conversationId)
    if (!session)
      throw this.#sessionNotFound(conversationId)
    return snapshot(session.state)
  }

  listGuests(): DesktopBrowserGuestDescriptor[] {
    this.#assertActive()
    return this.#sessions.values().map(session => ({ ...session.descriptor, pageId: session.state.pageId }))
  }

  attachGuest(sessionId: string, page: BrowserPage): void {
    const session = this.#requireSession(sessionId)
    if (page.isDestroyed()) {
      throw new BrowserHostError(
        'BROWSER_PAGE_FAILED',
        'Browser guest was destroyed before attachment',
      )
    }
    if (session.page === page)
      return
    if (session.page && !session.page.isDestroyed()) {
      throw new BrowserHostError(
        'BROWSER_PAGE_FAILED',
        'Browser session already has an attached guest',
      )
    }
    session.attach(page)
  }

  getGuestDescriptor(sessionId: string): DesktopBrowserGuestDescriptor {
    return { ...this.#requireSession(sessionId).descriptor }
  }

  #authorizeTurn(session: BrowserPageSession) {
    if (session.owner?.turn && session.conversationId) {
      const turn = this.#turns.get(session.conversationId, session.owner)
      if (turn?.authorize && sameBrowserExecution(turn, session.owner))
        session.networkAuthorization.continueDuringTurn(turn.authorize)
    }
  }

  async withNetworkAuthorization<T>(sessionId: string, authorize: NetworkAuthorizer, signal: AbortSignal | undefined, operation: () => Promise<T>, interact?: BrowserInteractionHandler): Promise<T> {
    const session = this.#requireSession(sessionId)
    this.#authorizeTurn(session)
    const pending = Promise.withResolvers<void>()
    session.pendingRequests.add(pending.promise)
    this.#sessions.setProtected(sessionId, 'operation', true)
    try {
      return await session.networkAuthorization.run(authorize, signal, async () => {
        const result = await operation()
        const url = session.page?.getURL()
        if (url && /^(?:https?|wss?):/.test(url))
          await session.networkAuthorization.authorize(url)
        return result
      }, () => {
        if (this.#sessions.get(sessionId) === session && session.state.status === 'loading')
          this.stop(sessionId)
        else if (!session.owner?.turn && session.page && !session.page.isDestroyed())
          session.page.stop()
      }, interact)
    }
    finally {
      session.pendingRequests.delete(pending.promise)
      pending.resolve()
      this.#sessions.setProtected(sessionId, 'operation', session.pendingRequests.size > 0)
    }
  }

  acquireControl(input: BrowserAcquireControlParams): BrowserControlLease {
    this.#operations.assertCanMutate()
    this.assertOwner(input.sessionId, input.owner)
    const session = this.#requireSession(input.sessionId)
    if (session.state.controller === 'agent')
      throw new BrowserHostError('BROWSER_IN_USE', 'Browser page already has an active controller')
    if (!session.conversationId)
      throw new BrowserHostError('BROWSER_CONTROL_REQUIRED', 'Standalone browser sessions remain under human control')
    this.#assertCurrentPage(session, input.pageId, 'before acquiring control')
    if (session.owner?.turn || session.state.status === 'error' || session.page)
      session.requirePage()
    session.cancelElementPick()
    session.networkAuthorization.requireAgentAuthorization()
    this.#advanceControlEpoch(session)
    session.state.controller = 'agent'
    this.#sessions.setProtected(input.sessionId, 'runtime', true)
    if (session.owner?.turn && !session.state.workState)
      this.#markWorking(session)
    else
      this.#publish(session)
    this.#emit({ kind: 'control', sessionId: input.sessionId, pageId: session.state.pageId, controller: 'agent', controlEpoch: session.state.controlEpoch })
    return {
      ...(session.owner ? { owner: session.owner } : {}),
      controller: 'agent',
      controlEpoch: session.state.controlEpoch,
      pageId: session.state.pageId,
      sessionId: session.state.sessionId,
    }
  }

  assertControl(input: BrowserReleaseControlParams): void {
    this.assertOwner(input.sessionId, input.owner)
    const session = this.#requireSession(input.sessionId)
    this.#assertCurrentPage(session, input.pageId, 'before input')
    this.#assertAgentControl(session, input.controlEpoch)
  }

  releaseControl(input: BrowserReleaseControlParams): DesktopBrowserState {
    this.assertOwner(input.sessionId, input.owner)
    const session = this.#requireSession(input.sessionId)
    this.#assertCurrentPage(session, input.pageId, 'before releasing control')
    this.#assertAgentControl(session, input.controlEpoch)
    return this.#returnHumanControl(session)
  }

  async respondToPassword(sessionId: string, requestId: string, password: BrowserPasswordAnswer | null): Promise<boolean> {
    const session = this.#sessions.get(sessionId)
    if (!session || session.state.controller !== 'agent')
      return false
    return session.respondToPassword(requestId, password)
  }

  respondToCertificate(input: DesktopBrowserCertificateResponse): boolean {
    this.#operations.assertCanMutate()
    return this.#sessions.get(input.sessionId)?.certificates.respond(input) ?? false
  }

  takeControl(sessionId: string): DesktopBrowserState {
    const session = this.#requireSession(sessionId)
    this.#promote(session)
    this.runtime.revokeControl(sessionId)
    session.networkAuthorization.useHumanControl()
    void session.feedback?.clear('cursor')
    if (session.owner?.turn && session.state.profileMode === 'default') {
      session.state.workState = 'user_controlled'
      this.#sessions.setProtected(sessionId, 'workspace', true)
    }
    return this.#returnHumanControl(session, true)
  }

  returnToAgent(sessionId: string, epoch: number): DesktopBrowserState {
    const session = this.#requireSession(sessionId)
    if (session.state.profileMode !== 'default' || session.state.workState !== 'user_controlled' || session.state.controlEpoch !== epoch)
      throw new BrowserHostError('BROWSER_TARGET_STALE', 'Browser handoff has changed')
    delete session.state.workState
    this.#sessions.setProtected(sessionId, 'workspace', false)
    return this.#returnHumanControl(session, true)
  }

  #assertReadingControl(session: BrowserPageSession, input: BrowserObserveParams | BrowserReadParams, epoch: number) {
    this.assertOwner(input.sessionId, input.owner)
    if (session.state.controlEpoch !== epoch)
      throw new BrowserHostError('BROWSER_TARGET_STALE', 'Browser control changed while reading')
  }

  async observe(input: BrowserObserveParams, actionTargetRef?: string): Promise<BrowserObservation> {
    this.assertOwner(input.sessionId, input.owner)
    const startedAt = performance.now()
    const session = this.#requireSession(input.sessionId)
    if (session.state.pageId !== input.pageId) {
      return Promise.reject(new BrowserHostError(
        'BROWSER_TARGET_STALE',
        'Browser page identity changed before observation',
      ))
    }
    const recoverablePageError = session.state.status === 'error'
      && session.state.error?.code === 'BROWSER_PAGE_FAILED'
    if (session.state.status === 'error' && session.state.error && !recoverablePageError) {
      return Promise.reject(new BrowserHostError(
        session.state.error.code,
        session.state.error.message,
        session.state.error.reason ?? null,
      ))
    }
    const controlEpoch = session.state.controlEpoch
    this.#markWorking(session)
    this.#sessions.touch(input.sessionId)
    await this.#waitForPage(session)
    if (session.dialogs?.pending) {
      this.#assertReadingControl(session, input, controlEpoch)
      return dialogObservation(session)
    }
    if (recoverablePageError)
      session.refreshPageState()
    const observation = await session.runWhileActive(async () => {
      await this.#waitForPostActionSettlement(session, false)
      const driver = this.#requireSemanticDriver(session)
      await driver.waitForObservationReady()
      this.#assertReadingControl(session, input, controlEpoch)
      this.#assertCurrentPage(session, input.pageId, 'before capturing observation')
      session.refreshPageState()
      return driver.observe({
        actionTargetRef,
        compact: input.compact,
        includeDiff: input.includeDiff,
        fullPage: input.fullPage,
        mode: input.mode,
        maxElements: input.maxElements,
        query: input.query,
        selector: input.selector,
        pageId: session.state.pageId,
        sessionId: session.state.sessionId,
        status: recoverablePageError || session.state.status === 'idle'
          ? 'ready'
          : session.state.status,
        title: session.state.title,
        url: session.state.url,
      })
    })
    this.#assertReadingControl(session, input, controlEpoch)
    this.#assertCurrentPage(session, input.pageId, 'after capturing observation')
    if (recoverablePageError) {
      session.state.error = null
      session.state.status = session.state.url === 'about:blank' ? 'idle' : 'ready'
      this.#publish(session)
    }
    this.#recordTiming(session, 'observation', startedAt)
    return observation
  }

  validateAction(input: BrowserValidateActionParams): void {
    this.assertOwner(input.sessionId, input.owner)
    const session = this.#requireSession(input.sessionId)
    this.#assertCurrentPage(session, input.pageId, 'before approved action validation')
    if (session.state.status === 'error' && session.state.error) {
      throw new BrowserHostError(
        session.state.error.code,
        session.state.error.message,
        session.state.error.reason ?? null,
      )
    }
    this.#sessions.touch(input.sessionId)
    assertBrowserTargets(session, this.#requireSemanticDriver(session), input)
  }

  async read(input: BrowserReadParams): Promise<BrowserReadContent> {
    this.assertOwner(input.sessionId, input.owner)
    const session = this.#requireSession(input.sessionId)
    this.#assertCurrentPage(session, input.pageId, 'before reading content')
    if (session.dialogs?.pending)
      throw new BrowserHostError('BROWSER_DIALOG_PENDING', 'Resolve the current page dialog first')
    const diagnostic = isBrowserDiagnosticMode(input.mode)
    if (diagnostic && (!input.owner || session.state.profileMode !== 'default'))
      throw new BrowserHostError('BROWSER_CONTROL_REQUIRED', 'Tab diagnostics require an owned browser page')
    const controlEpoch = session.state.controlEpoch
    this.#markWorking(session)
    await this.#waitForPage(session)
    this.#sessions.touch(input.sessionId)
    const content = await session.runWhileActive(async () => {
      const driver = this.#requireSemanticDriver(session)
      if (!diagnostic && !input.cursor) {
        await this.#waitForPostActionSettlement(session, false)
        await driver.waitForObservationReady()
      }
      this.#assertReadingControl(session, input, controlEpoch)
      this.#assertCurrentPage(session, input.pageId, 'before reading settled content')
      session.refreshPageState()
      return driver.read({
        ...input,
        status: session.state.status === 'loading' ? 'loading' : 'ready',
        title: session.state.title,
        url: session.state.url,
      }, session.diagnostics)
    })
    this.#assertReadingControl(session, input, controlEpoch)
    this.#assertCurrentPage(session, input.pageId, 'after reading content')
    return content
  }

  async #fillPassword(session: BrowserPageSession, driver: SemanticBrowserDriver, input: BrowserActParams, onDispatch: () => void, onSubmit: () => void, signal?: AbortSignal) {
    const { owner, action } = input
    const { conversationId, documentVersion, locationRevision, certificateException } = session
    const page = session.requirePage()
    const source = URL.parse(page.getURL())
    const turn = conversationId && owner?.turn ? this.#turns.get(conversationId, owner) : undefined
    if (!source || !['https:', 'http:'].includes(source.protocol) || !turn?.allowUserTabs) {
      throw new BrowserHostError('BROWSER_PASSWORD_UNAVAILABLE', 'Password entry requires an interactive browser tab')
    }

    const assertCurrent = () => {
      signal?.throwIfAborted()
      this.assertControl(input)
      if (page !== session.page || documentVersion !== session.documentVersion || locationRevision !== session.locationRevision
        || session.state.status !== 'ready' || page.getURL() !== source.href) {
        throw new BrowserHostError('BROWSER_TARGET_STALE', 'Login page changed', 'DOCUMENT_CHANGED')
      }
      const current = session.certificateException
      if (session.certificateExpired || current?.fingerprint !== certificateException?.fingerprint || current?.error !== certificateException?.error || (current && current.origin !== source.origin))
        throw new BrowserHostError('BROWSER_TARGET_STALE', 'Login page certificate changed', 'DOCUMENT_CHANGED')
    }
    assertCurrent()
    const cancel = () => session.cancelPasswordRequest()
    signal?.addEventListener('abort', cancel, { once: true })
    try {
      const receipt = await session.runWhileActive(() => driver.fillPassword(
        input,
        source.origin,
        (mode) => {
          assertCurrent()
          const options = action.kind === 'authenticate'
            ? {
                mode,
                ...(action.submitRef && { submit: true }),
                ...(mode === 'login' && source.protocol === 'https:' && !certificateException && session.state.profileMode === 'default' && { allowReuse: true }),
              }
            : undefined
          return session.requestPassword(source.origin, this.#passwords, options, turn)
        },
        assertCurrent,
        onDispatch,
        onSubmit,
      ), { timeoutMs: null })
      this.assertControl(input)
      if (session.state.background && session.documentVersion === documentVersion
        && (action.kind === 'fillPassword' || (action.kind === 'authenticate' && !action.submitRef))) {
        session.hasFormDraft = true
      }
      return receipt
    }
    finally {
      signal?.removeEventListener('abort', cancel)
      cancel()
    }
  }

  async #runAgentInput(session: BrowserPageSession, execute: () => Promise<BrowserActionReceipt>) {
    session.agentActionDepth += 1
    try {
      return await session.runWhileActive(execute)
    }
    finally {
      session.agentActionDepth -= 1
    }
  }

  async act(input: BrowserActParams, signal?: AbortSignal, dispatchedInput?: () => void): Promise<BrowserHostActionResult> {
    this.#operations.assertCanMutate()
    this.assertOwner(input.sessionId, input.owner)
    const queuedSession = this.#requireSession(input.sessionId)
    this.assertControl(input)
    const releaseQueue = await queuedSession.enqueueAction()
    const identity = { operationId: randomUUID(), sessionId: input.sessionId, pageId: input.pageId, action: input.action.kind }
    let receipt: BrowserActionReceipt = { effect: 'not-dispatched' }
    let dispatched = false
    let finished = false
    try {
      this.#operations.assertCanMutate()
      const session = this.#requireSession(input.sessionId)
      if (session !== queuedSession)
        throw this.#sessionNotFound(input.sessionId)
      this.assertOwner(input.sessionId, input.owner)
      this.#assertCurrentPage(session, input.pageId, 'before action')
      this.#assertAgentControl(session, input.controlEpoch)
      if (session.state.status === 'error' && session.state.error) {
        throw new BrowserHostError(
          session.state.error.code,
          session.state.error.message,
          session.state.error.reason ?? null,
        )
      }
      await this.#waitForPage(session)
      const assertControl = () => {
        signal?.throwIfAborted()
        if (finished)
          throw new BrowserHostError('BROWSER_CONTROL_REQUIRED', 'Browser action has ended')
        this.assertControl(input)
      }
      assertControl()
      const driver = this.#requireSemanticDriver(session)
      const { action } = input
      const { documentVersion, locationRevision, mainFrameCommitSequence } = session
      this.#sessions.touch(input.sessionId)
      assertBrowserTargets(session, driver, input)
      session.interactions.beginAction(['click', 'clickAt', 'dblclick', 'press'].includes(action.kind) || (action.kind === 'authenticate' && !!action.submitRef))
      const onDispatch = () => {
        assertControl()
        if (dispatched)
          return
        dispatchedInput?.()
        dispatched = true
        if (session.state.background && session.owner && session.conversationId
          && this.#turns.get(session.conversationId, session.owner)?.allowUserTabs
          && ['fill', 'type', 'select', 'setChecked', 'batch', 'upload'].includes(action.kind)) {
          session.hasFormDraft = true
        }
        if (action.kind !== 'authenticate')
          session.interactions.armPopup()
        receipt.effect = 'unknown'
        this.#emit({ kind: 'action', ...identity, phase: 'dispatched', effect: receipt.effect })
      }
      const execute = async (): Promise<BrowserActionReceipt> => {
        switch (action.kind) {
          case 'navigate':
            await this.#navigation.navigate(input.sessionId, action.url, 'document-ready', assertControl, onDispatch)
            return { effect: 'dispatched' }
          case 'back':
          case 'forward': {
            const history = session.requirePage().navigationHistory
            if (action.kind === 'back' ? !history.canGoBack() : !history.canGoForward())
              return { effect: 'no-effect' }
            onDispatch()
            if (action.kind === 'back')
              this.goBack(input.sessionId)
            else
              this.goForward(input.sessionId)
            return { effect: 'dispatched' }
          }
          case 'reload':
            if (session.state.url === 'about:blank')
              return { effect: 'no-effect' }
            onDispatch()
            await this.reload(input.sessionId, assertControl)
            return { effect: 'dispatched' }
          case 'stop':
            if (session.state.status !== 'loading')
              return { effect: 'no-effect' }
            onDispatch()
            this.stop(input.sessionId)
            return { effect: 'dispatched' }
          case 'wait':
            await this.#waitForActionCondition(session, action, input.controlEpoch, input)
            return { effect: 'confirmed', evidence: ['wait-satisfied'] }
          case 'dialog':
            await session.dialogs!.respond(action, assertControl, onDispatch)
            return { effect: 'confirmed', evidence: ['dialog'] }
          case 'fillPassword':
          case 'authenticate':
            return this.#fillPassword(session, driver, input, onDispatch, () => {
              assertControl()
              session.interactions.armPopup()
            }, signal)
          case 'upload':
          case 'download':
            await session.interactions.transfer(action, input.transfer, session.networkAuthorization, assertControl, (files, origin, arm) => session.runWhileActive(() => driver.upload(input, files, origin, assertControl, () => {
              arm()
              onDispatch()
            })), arm => this.#runAgentInput(session, () => driver.executeAction(input, assertControl, () => {
              arm()
              onDispatch()
            })), input.bytes)
            return { effect: 'confirmed', evidence: [action.kind === 'upload' ? 'files-selected' : 'download'] }
          case 'batch':
            return this.#runAgentInput(session, () => executeBrowserBatch(session, driver, input, assertControl, onDispatch, receipt))
          default:
            return this.#runAgentInput(session, () => driver.executeAction(input, assertControl, onDispatch))
        }
      }

      const result = action.kind === 'dialog' || !session.dialogs ? await execute() : await session.dialogs.race(execute())
      if (result)
        receipt = result
      else
        receipt = { ...receipt, effect: dispatched ? 'unknown' : 'not-dispatched', evidence: ['dialog'] }
      assertControl()
      if (dispatched && documentVersion === session.documentVersion)
        driver.invalidateDocument(true)
      if (receipt.effect === 'confirmed')
        this.#emit({ kind: 'action', ...identity, phase: 'confirmed', effect: receipt.effect })
      if (!session.dialogs?.pending) {
        session.refreshPageState()
        this.#publish(session)
        await this.#waitForPostActionSettlement(session, dispatched && !['scroll', 'hover', 'stop'].includes(action.kind))
      }
      assertControl()
      const navigated = mainFrameCommitSequence !== session.mainFrameCommitSequence || locationRevision !== session.locationRevision
      settleBrowserReceipt(receipt, session, navigated)
      if (navigated && ['navigate', 'back', 'forward', 'reload'].includes(action.kind))
        receipt.effect = 'confirmed'
      const observation = await this.observe({
        compact: true,
        includeDiff: true,
        owner: input.owner,
        pageId: session.state.pageId,
        sessionId: session.state.sessionId,
      }, getBrowserActionRef(action))
      assertControl()
      if (receipt.effect === 'confirmed')
        this.#emit({ kind: 'action', ...identity, phase: 'verified', effect: receipt.effect })
      return {
        actionKind: action.kind,
        receipt,
        ...(session.interactions.outcome && { outcome: session.interactions.outcome }),
        observation,
        state: session.runtimeState(),
      }
    }
    catch (error) {
      if (dispatched && queuedSession.state.pageId === input.pageId && queuedSession.state.controlEpoch === input.controlEpoch)
        queuedSession.semanticDriver?.invalidateDocument()
      const errorCode = error instanceof BrowserHostError || error instanceof SemanticBrowserDriverError ? error.code : 'BROWSER_PAGE_FAILED'
      if (error instanceof BrowserHostError && error.reason === 'WAIT_TIMEOUT')
        receipt = { effect: input.action.kind === 'wait' ? 'no-effect' : receipt.effect, evidence: ['wait-timeout'] }
      this.#emit({ kind: 'action', ...identity, phase: 'failed', effect: receipt.effect, errorCode })
      throw Object.assign(error instanceof Error ? error : new BrowserHostError(errorCode, 'Browser action failed'), { receipt })
    }
    finally {
      finished = true
      queuedSession.interactions.endAction()
      releaseQueue()
    }
  }

  readScreenshot(input: BrowserScreenshotReadInput): SemanticBrowserScreenshot {
    this.assertOwner(input.sessionId, input.owner)
    const session = this.#requireSession(input.sessionId)
    if (session.state.pageId !== input.pageId) {
      throw new BrowserHostError(
        'BROWSER_TARGET_STALE',
        'Browser page identity changed before screenshot resolution',
      )
    }
    this.#sessions.touch(input.sessionId)
    return this.#requireSemanticDriver(session).resolveScreenshot(input)
  }

  async captureScreenshot(sessionId: string): Promise<BrowserPageScreenshot> {
    const session = this.#requireSession(sessionId)
    if (!session.state.visible)
      throw new BrowserHostError('BROWSER_PAGE_FAILED', 'Screenshots require a visible browser page')
    const page = await this.#waitForPage(session)
    this.#sessions.touch(sessionId)
    const feedback = session.feedback
    const version = session.documentVersion
    if (!feedback || session.page !== page)
      throw new BrowserHostError('BROWSER_TARGET_STALE', 'Browser page changed before screenshot')
    const screenshot = await session.runWhileActive(() => feedback.capture(() => page.capturePage()))
    if (session.page !== page || session.documentVersion !== version)
      throw new BrowserHostError('BROWSER_TARGET_STALE', 'Browser page changed during screenshot')
    return {
      bytes: screenshot.toPNG(),
      title: page.getTitle().slice(0, 512),
    }
  }

  #downloadCaller(sessionId?: string): BrowserDownloadCaller | null {
    if (!sessionId)
      return { profileMode: 'default' }
    const session = this.#sessions.get(sessionId)
    if (session) {
      return {
        sessionId,
        profileMode: session.state.profileMode,
      }
    }
    return null
  }

  listDownloads(sessionId?: string) {
    const caller = this.#downloadCaller(sessionId)
    return caller ? this.downloads.list(caller) : []
  }

  actDownload(
    sessionId: string | undefined,
    id: string,
    action: BrowserDownloadAction,
    useTarget: (target: string, record: BrowserDownloadRetryTarget) => boolean | Promise<boolean>,
  ): boolean | Promise<boolean> {
    const caller = this.#downloadCaller(sessionId)
    if (!caller)
      return false
    return this.downloads.act(caller, id, action, useTarget)
  }

  clearDownloads(sessionId?: string): void {
    const caller = this.#downloadCaller(sessionId)
    if (caller)
      this.downloads.clear(caller)
  }

  readDownloadAttachment(id: string) {
    return this.downloads.readCompletedRegularFile(id)
  }

  retryDownloadForTarget(
    callerSessionId: string | undefined,
    url: string,
    record: BrowserDownloadRetryTarget,
  ): boolean {
    this.#operations.assertCanMutate()
    if (!browserNavigationTarget(url))
      return false
    if (record.profileMode === 'incognito')
      return callerSessionId === record.sessionId && this.retryDownload(record.sessionId, url)
    if (callerSessionId !== undefined) {
      const caller = this.#sessions.get(callerSessionId)
      if (!caller || caller.state.profileMode !== 'default')
        return false
      if (this.retryDownload(callerSessionId, url))
        return true
      if (record.sessionId !== callerSessionId) {
        const origin = this.#sessions.get(record.sessionId)
        if (origin && origin.state.profileMode === 'default')
          return this.retryDownload(record.sessionId, url)
      }
      return false
    }
    const candidates = [
      this.#sessions.get(record.sessionId),
      ...this.#sessions.values().filter(s => s.state.sessionId !== record.sessionId),
    ]
    const matching = candidates.filter((s): s is BrowserPageSession => !!s
      && s.state.profileMode === 'default'
      && s.state.controller === 'human'
      && s.state.workState !== 'working'
      && !!s.page?.downloadURL
      && !s.page.isDestroyed())
    const chosen = matching.find(s => s.state.visible) ?? matching[0]
    if (!chosen)
      return false
    chosen.interactions.activate(url)
    try {
      chosen.page!.downloadURL!(url)
      return true
    }
    catch {
      chosen.interactions.clearActivation()
      return false
    }
  }

  retryDownload(sessionId: string, url: string): boolean {
    this.#operations.assertCanMutate()
    const { page, state, interactions } = this.#requireSession(sessionId)
    if (!page?.downloadURL || page.isDestroyed() || !state.visible || state.controller !== 'human' || state.workState === 'working' || !browserNavigationTarget(url))
      return false
    interactions.activate(url)
    try {
      page.downloadURL(url)
      return true
    }
    catch {
      interactions.clearActivation()
      return false
    }
  }

  navigateFromAddress(sessionId: string, url: string) {
    this.#requireSession(sessionId).interactions.activate(browserNavigationTarget(url))
    return this.navigate(sessionId, url, 'document-ready')
  }

  navigate(sessionId: string, rawUrl: string, readiness: 'load' | 'document-ready' = 'load', assertControl: () => void = () => {}): Promise<DesktopBrowserState> {
    return this.#navigation.navigate(sessionId, rawUrl, readiness, assertControl)
  }

  goBack(sessionId: string): void { this.#navigation.goBack(sessionId) }
  goForward(sessionId: string): void { this.#navigation.goForward(sessionId) }
  reload(sessionId: string, assertControl: () => void = () => {}): Promise<void> { return this.#navigation.reload(sessionId, assertControl) }
  stop(sessionId: string): void { this.#navigation.stop(sessionId) }
  openLocalFile(sessionId: string, grant: BrowserLocalFileGrant, readiness: 'load' | 'document-ready' = 'load', assertControl: () => void = () => {}): Promise<DesktopBrowserState> {
    return this.#navigation.openLocalFile(sessionId, grant, readiness, assertControl)
  }

  async #replaceSessionProfile(
    current: BrowserPageSession,
    profileMode: DesktopBrowserProfileMode,
  ): Promise<DesktopBrowserState> {
    const conversationId = current.state.conversationId
    const restoreVisibility = current.state.visible && !this.#isContextSurface(current.state.sessionId)
    const restoreUrl = current.state.url.startsWith('file:') ? null : current.state.url
    const tabId = this.#sessions.getTabId(current.state.sessionId)
    this.#sessions.remove(current.state.sessionId)
    await current.whenIdle()

    const state = this.#ensureSession(conversationId, profileMode, tabId, current.state.owner, { previous: current })
    if (restoreVisibility) {
      this.setSurface({
        sessionId: state.sessionId,
        visible: true,
      })
    }
    if (restoreUrl && restoreUrl !== 'about:blank') {
      try {
        await this.navigate(state.sessionId, restoreUrl)
      }
      catch (error) {
        if (!(error instanceof BrowserHostError))
          throw error
      }
    }
    return this.getState(state.sessionId)
  }

  setSurface(input: DesktopBrowserSetSurfaceInput, source: 'workbench' | 'presentation' = 'workbench'): void {
    if (!input.visible && !this.#sessions.get(input.sessionId))
      return
    const session = this.#requireSession(input.sessionId)
    const detached = this.#isDetachedSurface(input.sessionId)
    const context = this.#isContextSurface(input.sessionId)
    if ((context || detached) && source !== 'presentation')
      return
    if (!input.visible) {
      this.#hide(session, detached || context)
      return
    }

    if (detached) {
      session.cancelElementPick()
    }
    else if (!context) {
      for (const other of this.#sessions.values()) {
        if (other !== session && !this.#isDetachedSurface(other.state.sessionId) && !this.#isContextSurface(other.state.sessionId))
          this.#hide(other)
      }
    }
    this.#sessions.setProtected(session.state.sessionId, 'surface', true)
    if (!session.state.visible) {
      session.state.visible = true
      session.markActive()
      this.#publish(session)
    }
  }

  async #waitForActionCondition(
    session: BrowserPageSession,
    action: BrowserWaitAction,
    controlEpoch: number,
    reference: { documentRevision: number, observationId: string },
  ): Promise<void> {
    const satisfied = await this.#pollWaitCondition(session, action, {
      controlEpoch,
      reference,
    })
    if (!satisfied) {
      throw new BrowserHostError(
        'BROWSER_PAGE_FAILED',
        'Browser wait condition timed out',
        'WAIT_TIMEOUT',
      )
    }
  }

  #recordTiming(session: BrowserPageSession, phase: 'guest_ready' | 'authorized' | 'document_ready' | 'load_complete' | 'observation', startedAt: number): void {
    this.#emit({ kind: 'timing', sessionId: session.state.sessionId, pageId: session.state.pageId, phase, durationMs: Math.max(0, performance.now() - startedAt) })
  }

  async waitFor(sessionId: string, spec: BrowserWaitSpec): Promise<BrowserWaitOutcome> {
    const session = this.#requireSession(sessionId)
    await this.#waitForPage(session)
    const startedAt = Date.now()
    const satisfied = await session.runWhileActive(() => this.#pollWaitCondition(session, spec, {}))
    return {
      condition: spec.condition,
      elapsedMs: Date.now() - startedAt,
      satisfied,
    }
  }

  async #pollWaitCondition(
    session: BrowserPageSession,
    spec: BrowserWaitRequest,
    options: {
      controlEpoch?: number
      reference?: { documentRevision: number, observationId: string }
    },
  ): Promise<boolean> {
    const initialUrl = session.state.url
    const responseCursor = session.diagnostics.responseCursor
    const deadline = Date.now() + spec.timeoutMs
    const usesProbe = spec.condition === 'text-visible'
      || spec.condition === 'ref-visible'
      || spec.condition === 'ref-hidden'
      || spec.condition === 'dom-stable'
    const stability = { lastFingerprint: null as string | null, stableSince: null as number | null }
    while (true) {
      if (this.#sessions.get(session.state.sessionId) !== session)
        throw this.#sessionNotFound(session.state.sessionId)
      if (options.controlEpoch !== undefined)
        this.#assertAgentControl(session, options.controlEpoch)
      if (session.state.status === 'error' && session.state.error) {
        throw new BrowserHostError(
          session.state.error.code,
          session.state.error.message,
          session.state.error.reason ?? null,
        )
      }
      if (session.dialogs?.pending)
        throw new BrowserHostError('BROWSER_DIALOG_PENDING', 'A dialog is blocking this page')
      if (spec.condition === 'network-response' && options.reference)
        this.#requireSemanticDriver(session).assertDocumentRevision(options.reference.documentRevision)
      if (await this.#evaluateWaitCondition(session, spec, initialUrl, options.reference, stability, responseCursor))
        return true
      const remainingMs = deadline - Date.now()
      if (remainingMs <= 0)
        return false
      await wait(Math.min(
        remainingMs,
        usesProbe ? BROWSER_WAIT_PROBE_INTERVAL_MS : BROWSER_WAIT_STATE_INTERVAL_MS,
      ))
    }
  }

  async #evaluateWaitCondition(
    session: BrowserPageSession,
    spec: BrowserWaitRequest,
    initialUrl: string,
    reference: { documentRevision: number, observationId: string } | undefined,
    stability: { lastFingerprint: string | null, stableSince: number | null },
    responseCursor: number,
  ): Promise<boolean> {
    switch (spec.condition) {
      case 'network-response':
        return session.diagnostics.hasResponse(spec.pattern, responseCursor)
      case 'page-ready':
        return session.state.status === 'ready'
      case 'url-changed':
        return session.state.url !== initialUrl
      case 'url-matches':
        return session.state.url.includes(spec.pattern)
      case 'text-visible': {
        if (session.state.status === 'loading' && session.documentReadySequence !== session.navigationSequence)
          return false
        const driver = this.#requireSemanticDriver(session)
        return driver.isTextVisible(spec.text).catch(swallowDriverProbeFailure)
      }
      case 'ref-visible':
      case 'ref-hidden': {
        if (!reference)
          throw new BrowserHostError('BROWSER_TARGET_STALE', 'Browser wait target requires an observation')
        const driver = this.#requireSemanticDriver(session)
        const visible = await driver.isTargetVisible({ ...reference, ref: spec.ref })
        return spec.condition === 'ref-visible' ? visible : !visible
      }
      case 'dom-stable': {
        if (session.state.status === 'loading' && session.documentReadySequence !== session.navigationSequence) {
          stability.lastFingerprint = null
          stability.stableSince = null
          return false
        }
        const driver = this.#requireSemanticDriver(session)
        const fingerprint = await driver.fingerprintDocument().catch(() => null)
        const now = Date.now()
        if (fingerprint === null || fingerprint !== stability.lastFingerprint) {
          stability.lastFingerprint = fingerprint
          stability.stableSince = fingerprint === null ? null : now
          return false
        }
        return stability.stableSince !== null
          && now - stability.stableSince >= (spec.quietMs ?? BROWSER_WAIT_DEFAULT_QUIET_MS)
      }
    }
  }

  async #waitForPostActionSettlement(
    session: BrowserPageSession,
    detectNavigation: boolean,
  ): Promise<void> {
    if (detectNavigation)
      await wait(BROWSER_ACTION_NAVIGATION_DETECTION_MS)
    const deadline = session.certificates.navigationTime + BROWSER_NAVIGATION_SETTLE_TIMEOUT_MS
    while (!session.dialogs?.pending && session.state.status === 'loading' && session.documentReadySequence !== session.navigationSequence) {
      if (this.#sessions.get(session.state.sessionId) !== session)
        throw this.#sessionNotFound(session.state.sessionId)
      if (session.state.error) {
        throw new BrowserHostError(
          session.state.error.code,
          session.state.error.message,
          session.state.error.reason ?? null,
        )
      }
      const remainingMs = deadline - session.certificates.navigationTime
      if (remainingMs <= 0) {
        throw new BrowserHostError(
          'BROWSER_PAGE_FAILED',
          'Browser action navigation did not settle',
        )
      }
      await wait(Math.min(remainingMs, 50))
    }
  }

  close(sessionId: string): Promise<void> {
    const session = this.#requireSession(sessionId)
    this.#sessions.remove(sessionId)
    return session.waitForCleanup()
  }

  releaseRuntimeControl(): void {
    if (this.#disposed)
      return
    this.#turns.clear()
    this.runtime.disconnect()
    for (const session of this.#sessions.values()) {
      if (session.temporary || session.retention === 'draft' || session.manualClaim || session.state.controller === 'agent' || session.state.workState === 'working')
        this.#finishWork(session)
    }
  }

  dispose(): void {
    if (this.#disposed)
      return
    this.#disposed = true
    this.#window?.off('closed', this.#windowClosedListener)
    this.#window?.webContents.off('will-attach-webview', this.#willAttachWebviewListener)
    this.#turns.clear()
    const pending = [...this.#sessions.values().map(session => session.actionTail), this.runtime.dispose()]
    this.downloads.dispose()
    this.#sessions.dispose()
    this.#evictedConversationIds.clear()
    this.#drained = Promise.allSettled([...pending, ...this.#cleanup]).then(() => this.#changes.dispose())
  }

  whenIdle(): Promise<void> {
    return this.#drained
  }

  #assertActive(): void {
    if (this.#disposed)
      throw new BrowserHostError('BROWSER_SESSION_NOT_FOUND', 'Browser host is disposed')
  }

  #createSession(
    conversationId: string | null,
    sessionId: string,
    profileMode: DesktopBrowserProfileMode,
    owner?: BrowserPageOwner,
    partition?: string,
  ): BrowserPageSession {
    const descriptor: DesktopBrowserGuestDescriptor = {
      ...(owner && conversationId ? { owner: { ...owner }, conversationId } : {}),
      partition: partition ?? (profileMode === 'default'
        ? BROWSER_DEFAULT_PARTITION
        : `buddy-browser-incognito:${sessionId}`),
      sessionId,
    }
    let devToolsOpen = false
    const session: BrowserPageSession = new BrowserPageSession({
      getFreezeDelay: this.#getFreezeDelay,
      onActivityError: this.#onActivityError,
      descriptor,
      createId: this.#createId,
      getDefaultZoomFactor: this.#getDefaultZoomFactor,
      operations: this.#operations,
      onStateChanged: (state) => {
        if (session.page && session.pageFind.active && (!state.visible || state.controller !== 'human' || state.workState === 'working'
          || state.status !== 'ready' || !session.pageFind.isCurrent(session.documentVersion))) {
          session.pageFind.stop(session.page)
        }
        if (devToolsOpen !== !!state.devToolsOpen) {
          devToolsOpen = !!state.devToolsOpen
          this.#sessions.setProtected(sessionId, 'devtools', devToolsOpen)
        }
        this.#emit({ kind: 'state', state })
      },
      onGuestChanged: (status) => {
        this.#emit({ kind: 'guest', status, sessionId, pageId: session.state.pageId })
        if (status === 'attached' || this.#sessions.get(sessionId) !== session)
          return
        if (session.temporary)
          this.#sessions.remove(sessionId)
        else if (status === 'detached')
          this.#endWork(session)
      },
      onHumanInput: () => this.#acceptHumanPageInput(session),
      onPageShortcut: this.#onPageShortcut,
      onPageMenu: this.#onPageMenu,
      interactions: {
        openWindow: (details, agent) => this.#openChild(session, details, agent),
        openExternal: this.#openExternal ? url => this.#openExternal?.(url, { sessionId, pageId: session.state.pageId }) : undefined,
        download: item => this.#startDownload(session, item),
      },
      isCurrent: () => this.#sessions.get(sessionId) === session,
      state: {
        ...(owner ? { owner: { ...owner } } : {}),
        ...(owner?.turn && { background: true }),
        zoomFactor: this.#getDefaultZoomFactor(),
        canGoBack: false,
        canGoForward: false,
        controller: 'human',
        controlEpoch: 0,
        conversationId,
        error: null,
        pageId: this.#createId(),
        profileMode,
        sessionId,
        status: 'idle',
        title: '',
        url: 'about:blank',
        visible: false,
      },
    })
    return session
  }

  #teardownSession(
    session: BrowserPageSession,
    reason: BrowserSessionTeardownReason,
  ): void | Promise<void> {
    if (reason === 'evicted') {
      if (session.state.conversationId && !session.state.owner?.tabId)
        this.#evictedConversationIds.add(session.state.conversationId)
      session.state.error = {
        code: 'BROWSER_SESSION_EVICTED',
        message: 'Inactive browser session was released',
      }
      session.state.status = 'error'
    }
    session.state.visible = false
    this.downloads.release(session.state.sessionId)
    this.#navigation.release(session)
    this.runtime.revokeControl(session.state.sessionId)
    this.#revokeSession(session.state.sessionId)
    session.releasePage(this.#cancelledSessions.has(session)
      ? new BrowserHostError('BROWSER_CONTROL_REQUIRED', 'Browser execution was cancelled')
      : undefined)
    const cleanup = session.whenIdle()
    this.#cleanup.add(cleanup)
    void cleanup.finally(() => this.#cleanup.delete(cleanup)).catch(this.#onActivityError)
    session.pageReady.reject(this.#sessionNotFound(session.state.sessionId))
    this.#emit({ kind: 'session', state: snapshot(session.state), status: 'closed', reason })
    return session.page ? cleanup : undefined
  }

  #hide(session: BrowserPageSession, retainSurface = false): void {
    void session.feedback?.clear('cursor')
    session.cancelElementPick()
    this.#sessions.setProtected(session.state.sessionId, 'surface', retainSurface)
    if (session.state.visible) {
      session.interactions.clearActivation()
      session.state.visible = false
      session.markActive()
      this.#publish(session)
    }
  }

  #publish(session: BrowserPageSession): void {
    session.publish()
  }

  #emit(fact: BrowserHostFact): void {
    this.#changes.fire(copyEventSnapshot({ ...fact, revision: ++this.#revision }))
  }

  #assertCurrentPage(
    session: BrowserPageSession,
    pageId: string,
    operation: string,
  ): void {
    if (this.#sessions.get(session.state.sessionId) === session && session.state.pageId === pageId)
      return
    throw new BrowserHostError(
      'BROWSER_TARGET_STALE',
      `Browser page identity changed ${operation}`,
    )
  }

  #assertAgentControl(session: BrowserPageSession, controlEpoch: number): void {
    session.assertControl({ controlEpoch, pageId: session.state.pageId })
  }

  #advanceControlEpoch(session: BrowserPageSession): void {
    session.advanceControlEpoch()
    session.cancelPasswordRequest()
    session.certificates.cancel()
  }

  #acceptHumanPageInput(session: BrowserPageSession): void {
    if (!session.state.visible)
      return
    this.#onHumanInput?.(session.state.sessionId)
    session.networkAuthorization.useHumanControl()
    this.#sessions.touch(session.state.sessionId)
    if (session.state.workState === 'working' || session.state.controller === 'agent') {
      this.takeControl(session.state.sessionId)
      return
    }
    if (!session.owner && !session.state.workState)
      this.#advanceControlEpoch(session)
    session.semanticDriver?.invalidateDocument()
  }

  #returnHumanControl(
    session: BrowserPageSession,
    invalidateObservation = false,
  ): DesktopBrowserState {
    this.#advanceControlEpoch(session)
    session.state.controller = 'human'
    if (invalidateObservation) {
      session.passwordGrant.revoke()
      session.dialogs?.clear()
      session.semanticDriver?.invalidateDocument()
    }
    this.#sessions.setProtected(session.state.sessionId, 'runtime', false)
    this.#publish(session)
    this.#emit({ kind: 'control', sessionId: session.state.sessionId, pageId: session.state.pageId, controller: 'human', controlEpoch: session.state.controlEpoch })
    return snapshot(session.state)
  }

  #configureGuestAttachment(
    event: ElectronEvent,
    webPreferences: WebPreferences,
    params: Record<string, string>,
  ): void {
    const descriptor = this.#sessions.values().find(candidate => (
      candidate.descriptor.partition === params.partition
    ))?.descriptor
    if (!descriptor || params.src !== 'about:blank') {
      event.preventDefault()
      return
    }

    delete params.allowpopups
    delete params.preload
    delete webPreferences.preload
    Object.assign(webPreferences, {
      allowRunningInsecureContent: false,
      contextIsolation: true,
      devTools: false,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      nodeIntegrationInWorker: false,
      partition: descriptor.partition,
      sandbox: true,
      webSecurity: true,
      webviewTag: false,
    } satisfies WebPreferences)
  }

  #requireSemanticDriver(session: BrowserPageSession): SemanticBrowserDriver {
    const driver = session.semanticDriver
    if (!driver) {
      throw new BrowserHostError(
        'BROWSER_PAGE_FAILED',
        'Browser guest is not attached',
      )
    }
    return driver
  }

  async #waitForPage(session: BrowserPageSession): Promise<BrowserPage> {
    const page = session.page
    if (page && !page.isDestroyed()) {
      session.requirePage()
      await session.resumePage()
      return session.requirePage()
    }
    this.#requestGuestAttachment()
    await waitForBrowserPage(session.pageReady.promise)
    await session.resumePage()
    return session.requirePage()
  }

  #requireSession(sessionId: string): BrowserPageSession {
    this.#assertActive()
    const session = this.#sessions.get(sessionId)
    if (!session)
      throw this.#sessionNotFound(sessionId)
    return session
  }

  #sessionNotFound(sessionId: string): BrowserHostError {
    return new BrowserHostError(
      'BROWSER_SESSION_NOT_FOUND',
      `Browser session is unavailable: ${sessionId}`,
    )
  }
}

function swallowDriverProbeFailure(error: unknown): false {
  if (error instanceof SemanticBrowserDriverError && error.code === 'BROWSER_PAGE_FAILED')
    return false
  throw error
}

function waitForBrowserPage(promise: Promise<BrowserPage>): Promise<BrowserPage> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new BrowserHostError(
        'BROWSER_PAGE_FAILED',
        'Browser guest did not attach to the Desktop renderer',
      ))
    }, BROWSER_GUEST_ATTACH_TIMEOUT_MS)
    void promise.then((page) => {
      clearTimeout(timeout)
      resolve(page)
    }, (error) => {
      clearTimeout(timeout)
      reject(error)
    })
  })
}

function wait(durationMs: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, durationMs))
}

export type { BrowserLocalFileGrant } from './BrowserSecurityPolicy'
