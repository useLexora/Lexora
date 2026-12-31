import type {
  BrowserAcquireControlParams,
  BrowserAcquireControlResult,
  BrowserActParams,
  BrowserActResult,
  BrowserCapabilityActParams,
  BrowserCapabilityActToolInput,
  BrowserCloseResult,
  BrowserDescriptor,
  BrowserErrorCode,
  BrowserObservation,
  BrowserObservedElement,
  BrowserObserveParams,
  BrowserObserveResult,
  BrowserOpenResult,
  BrowserPageOwner,
  BrowserReadOptions,
  BrowserReadParams,
  BrowserReadResult,
  BrowserReleaseControlParams,
  BrowserReleaseControlResult,
  BrowserScreenshotReadParams,
  BrowserScreenshotReadResult,
  BrowserSelector,
  BrowserStateResult,
  BrowserStateSnapshot,
  BrowserValidateActionParams,
  BrowserValidateActionResult,
  BrowserWaitSpec,
} from '../../../shared/browser'
import type { BrowserTabsResult } from '../../../shared/browser/results'
import type { BrowserWorkspaceParams } from '../../../shared/browser/session'
import type { NetworkAuthorizer } from '../../../shared/network/networkAuthorization'
import type { BrowserApprovalReviewInput } from '../../../shared/permissions/approvalReviewPayload'
import type { LinuxWorkspace } from '../../../shared/spaces/linuxWorkspace'
import type { BrowserActionClassification } from '../approvals/browser/classifyBrowserAction'
import type { DirectoryGrant } from '../directories/resolveGrantedPath'
import type {
  OpenBrowserLocalInput,
  OpenBrowserUrlInput,
} from './BrowserHostClient'
import { createHash, randomUUID } from 'node:crypto'
import { getBrowserActionRef, supportsBrowserTargetAction } from '../../../shared/browser'
import { browserActionDisplayKind } from '../../../shared/browser/actions'
import { sameBrowserExecution } from '../../../shared/browser/session'
import { Emitter } from '../../../shared/events/Emitter'
import { copyEventSnapshot } from '../../../shared/events/eventSnapshot'
import { classifyBrowserAction } from '../approvals/browser/classifyBrowserAction'
import { prepareBrowserFileTransfer } from './browserFileTransfer'
import { isExternalBrowser, matchesBrowser } from './browserTarget'

export type BrowserCapabilityOpenTarget = {
  browser?: BrowserSelector
  kind: 'url'
  until?: BrowserWaitSpec
  url: string
} | {
  entryPath: string
  kind: 'local-file'
  until?: BrowserWaitSpec
}

export type BrowserCapabilityObserveInput = Omit<BrowserObserveParams, 'owner' | 'pageId' | 'sessionId'>

export type BrowserCapabilityActInput = BrowserCapabilityActToolInput

export type BrowserCapabilityActionClassificationResult
  = (BrowserActionClassification & {
    approvalReview?: BrowserApprovalReviewInput
  })
  | { blocked: true, reason: 'BROWSER_TARGET_STALE' | 'BROWSER_DIALOG_PENDING' }

export type BrowserActionApprovalValidationResult
  = { blocked: true, reason: BrowserErrorCode }
    | null

export interface BrowserCapabilityHost {
  workspace?: (input: BrowserWorkspaceParams, signal?: AbortSignal, authorize?: NetworkAuthorizer) => Promise<BrowserTabsResult>
  acquireControl: (
    input: BrowserAcquireControlParams,
  ) => Promise<BrowserAcquireControlResult>
  act: (input: BrowserActParams) => Promise<BrowserActResult>
  cancel: (conversationId: string, owner: BrowserPageOwner) => Promise<BrowserCloseResult>
  close: (sessionId: string, owner?: BrowserPageOwner) => Promise<BrowserCloseResult>
  findSession?: (conversationId: string, owner: BrowserPageOwner) => Promise<BrowserStateResult>
  getState: (sessionId: string, owner?: BrowserPageOwner) => Promise<BrowserStateResult>
  observe: (input: BrowserObserveParams) => Promise<BrowserObserveResult>
  read: (input: BrowserReadParams) => Promise<BrowserReadResult>
  readScreenshot: (input: BrowserScreenshotReadParams) => Promise<BrowserScreenshotReadResult>
  openLocal: (input: OpenBrowserLocalInput) => Promise<BrowserOpenResult>
  openUrl: (input: OpenBrowserUrlInput) => Promise<BrowserOpenResult>
  releaseControl: (
    input: BrowserReleaseControlParams,
  ) => Promise<BrowserReleaseControlResult>
  validateAction: (
    input: BrowserValidateActionParams,
  ) => Promise<BrowserValidateActionResult>
}

export interface BrowserCapabilityServiceOptions {
  getOwner: () => BrowserPageOwner
  getExecutionGrants?: (toolCallId: string) => readonly DirectoryGrant[]
  conversationId: string
  getGrants: () => readonly DirectoryGrant[]
  host: BrowserCapabilityHost
  linuxWorkspace?: LinuxWorkspace
}

type BrowserFailure = Extract<BrowserStateResult, { ok: false }>

interface BrowserPolicyObservation {
  dialog?: BrowserObservation['dialog']
  documentRevision: number
  elements: ReadonlyMap<string, BrowserObservedElement>
  observationContainsHumanInput: boolean
  observationId: string
  pageId: string
  sessionId: string
  url: BrowserObservation['url']
}

export type BrowserCapabilityChange = {
  readonly revision: number
  readonly kind: 'binding' | 'policy'
  readonly sessionId: string | null
  readonly pageId: string | null
  readonly observationId: string | null
  readonly documentRevision: number | null
  readonly count: number
} | {
  readonly revision: number
  readonly kind: 'action' | 'control'
  readonly operationId: string
  readonly phase: 'dispatched' | 'response-received' | 'response-unknown' | 'caller-settled' | 'acquired' | 'released' | 'release-unknown'
  readonly cancelled: boolean
  readonly accepted?: boolean
  readonly controlEpoch?: number
}

export class BrowserCapabilityService {
  readonly #changes = new Emitter<BrowserCapabilityChange>(() => console.error('BROWSER_CAPABILITY_OBSERVER_FAILED'))
  readonly onDidChange = this.#changes.event
  readonly #shutdown = new AbortController()
  readonly #pending = new Set<Promise<unknown>>()
  #revision = 0
  #disposing: Promise<void> | undefined
  readonly #conversationId: string
  readonly #getGrants?: () => readonly DirectoryGrant[]
  readonly #host: BrowserCapabilityHost
  #browser?: BrowserDescriptor
  readonly #claimed?: { sessionId: string, pageId: string }
  #policyObservation: BrowserPolicyObservation | null = null
  #sessionId: string | null = null
  readonly #getOwner: () => BrowserPageOwner
  #owner: BrowserPageOwner | null = null
  #operationTail: Promise<unknown> = Promise.resolve()
  #cancellation: { owner: BrowserPageOwner, pending: Promise<void> } | null = null

  constructor(options: BrowserCapabilityServiceOptions, browser?: BrowserDescriptor, claimed?: { sessionId: string, pageId: string }) {
    this.#browser = browser
    this.#claimed = claimed
    this.#conversationId = options.conversationId
    this.#getOwner = options.getOwner
    this.#getGrants = options.linuxWorkspace ? undefined : options.getGrants
    this.#host = options.host
  }

  get snapshot() { return copyEventSnapshot({ revision: this.#revision, stopping: this.#shutdown.signal.aborted, pending: this.#pending.size, ...this.#binding() }) }

  open(target: BrowserCapabilityOpenTarget, grants?: readonly DirectoryGrant[], signal?: AbortSignal): Promise<BrowserOpenResult> {
    const captured = copyEventSnapshot(target)
    let capturedGrants: readonly DirectoryGrant[] = []
    if (captured.kind === 'local-file') {
      if (!this.#getGrants)
        return Promise.resolve({ ok: false, error: { code: 'BROWSER_PERMISSION_DENIED', reason: 'UNSUPPORTED_PROTOCOL', recovery: null } })
      capturedGrants = (grants ?? this.#getGrants()).map(cloneGrant)
    }
    return this.#queue(() => this.#open(captured, capturedGrants), signal)
  }

  async #open(target: BrowserCapabilityOpenTarget, grants: readonly DirectoryGrant[]): Promise<BrowserOpenResult> {
    this.#setPolicy(null)
    const result = target.kind === 'url'
      ? await this.#host.openUrl({
          conversationId: this.#conversationId,
          owner: this.#owner!,
          ...(target.browser && { browser: target.browser }),
          ...(target.until ? { until: target.until } : {}),
          url: target.url,
        })
      : await this.#host.openLocal({
          conversationId: this.#conversationId,
          owner: this.#owner!,
          entryPath: target.entryPath,
          grants: grants.map(cloneGrant),
          ...(target.until ? { until: target.until } : {}),
        })
    if (!result.ok) {
      this.#clearUnavailableBinding(result.error.code)
      return result
    }
    const requested = target.kind === 'url' ? target.browser : undefined
    if (result.state.conversationId !== this.#conversationId || !sameOwner(result.state.owner, this.#owner)) {
      this.#setBinding(null)
      return sessionNotFound()
    }
    if (!matchesBrowser(result.state.browser, requested ?? { source: 'builtin' })
      || (requested?.source === 'chromium' && !result.state.browser?.ephemeral)) {
      this.#setBinding(null)
      return targetStale()
    }
    this.#browser = result.state.browser
    this.#setBinding(result.state.sessionId)
    return result
  }

  observe(input: BrowserCapabilityObserveInput = {}, signal?: AbortSignal): Promise<BrowserObserveResult> {
    const captured = { ...input }
    return this.#queue(() => this.#observe(captured), signal)
  }

  async #observe(input: BrowserCapabilityObserveInput): Promise<BrowserObserveResult> {
    this.#setPolicy(null)
    const state = await this.#getState()
    if (!state.ok)
      return state
    const request: BrowserObserveParams = {
      ...input,
      owner: this.#owner!,
      pageId: state.state.pageId,
      sessionId: state.state.sessionId,
    }
    const result = await this.#host.observe(request)
    if (!result.ok) {
      this.#clearUnavailableBinding(result.error.code)
      return result
    }
    if (result.observation.sessionId !== state.state.sessionId) {
      this.#setBinding(null)
      return sessionNotFound()
    }
    if (result.observation.pageId !== state.state.pageId)
      return targetStale()
    this.#setPolicy(createPolicyObservation(result.observation))
    return result
  }

  read(input: BrowserReadOptions, signal?: AbortSignal): Promise<BrowserReadResult> {
    const captured = copyEventSnapshot(input)
    return this.#queue(async () => {
      const state = await this.#getState()
      if (!state.ok)
        return state
      const result = await this.#host.read({ ...captured, owner: this.#owner!, pageId: state.state.pageId, sessionId: state.state.sessionId })
      if (!result.ok) {
        this.#clearUnavailableBinding(result.error.code)
        return result
      }
      if (result.content.sessionId !== state.state.sessionId) {
        this.#setBinding(null)
        return sessionNotFound()
      }
      if (result.content.pageId !== state.state.pageId)
        return targetStale()
      return result
    }, signal)
  }

  readScreenshot(observation: BrowserObservation): Promise<BrowserScreenshotReadResult> {
    const captured = copyEventSnapshot(observation)
    const owner = this.#owner
    return this.#track(async () => {
      const matches = () => sameOwner(owner, this.#getOwner()) && captured.sessionId === this.#sessionId
        && captured.pageId === this.#policyObservation?.pageId
        && captured.observationId === this.#policyObservation?.observationId
        && captured.documentRevision === this.#policyObservation?.documentRevision
      if (!captured.screenshot || !matches())
        return targetStale()
      const result = await this.#host.readScreenshot({
        owner: owner!,
        documentRevision: captured.documentRevision,
        observationId: captured.observationId,
        pageId: captured.pageId,
        screenshotId: captured.screenshot.screenshotId,
        sessionId: captured.sessionId,
      })
      return matches() ? result : targetStale()
    })
  }

  classifyAction(
    input: BrowserCapabilityActInput,
  ): BrowserCapabilityActionClassificationResult {
    const resolved = this.#resolveActInput(input)
    if (!resolved)
      return staleClassification()
    const observation = this.#policyObservation!
    const ref = getBrowserActionRef(resolved.action)
    const target = ref ? observation.elements.get(ref) ?? null : null
    if (ref && (!target || target.frameId !== resolved.frameId))
      return staleClassification()
    const { action } = resolved
    if (action.kind === 'dialog' && observation.dialog?.dialogId !== action.dialogId)
      return staleClassification()
    if (observation.dialog && action.kind !== 'dialog')
      return { blocked: true, reason: 'BROWSER_DIALOG_PENDING' }
    if (action.kind === 'batch') {
      for (const item of action.actions) {
        const control = observation.elements.get(item.ref)
        if (control?.inputMode)
          return { blocked: true, reason: 'BROWSER_HUMAN_INPUT_REQUIRED' }
        if (!control || control.frameId !== resolved.frameId || !supportsBrowserTargetAction(control, item))
          return staleClassification()
      }
    }
    if (action.kind === 'authenticate' || action.kind === 'drag') {
      const refs = action.kind === 'drag' ? [action.toRef] : [action.usernameRef, action.submitRef]
      for (const ref of refs) {
        if (!ref)
          continue
        const control = observation.elements.get(ref)
        if (!control || control.frameId !== resolved.frameId)
          return staleClassification()
        if (control.inputMode || control.actions.includes('upload'))
          return { blocked: true, reason: 'BROWSER_HUMAN_INPUT_REQUIRED' }
      }
    }
    const classification = classifyBrowserAction({
      action,
      observationContainsHumanInput: observation.observationContainsHumanInput,
      target,
    })
    if ('blocked' in classification)
      return classification
    if (target && !supportsBrowserTargetAction(target, resolved.action)) {
      return staleClassification()
    }
    if (classification.access === 'interaction') {
      return {
        ...classification,
        approvalReview: createBrowserApprovalReview(
          resolved,
          observation,
          target,
        ),
      }
    }
    return classification
  }

  validateActionApproval(input: BrowserCapabilityActInput, expectedReview: BrowserApprovalReviewInput): Promise<BrowserActionApprovalValidationResult> {
    const captured = structuredClone(input)
    const review = structuredClone(expectedReview)
    return this.#track(() => this.#validateActionApproval(captured, review))
  }

  async #validateActionApproval(input: BrowserCapabilityActInput, expectedReview: BrowserApprovalReviewInput): Promise<BrowserActionApprovalValidationResult> {
    const resolved = this.#resolveActInput(input)
    if (!resolved) {
      this.#setPolicy(null)
      return staleApprovalValidation()
    }
    const classification = this.classifyAction(resolved)
    if (
      'blocked' in classification
      || !classification.approvalReview
      || classification.approvalReview.actionDigest !== expectedReview.actionDigest
      || classification.approvalReview.sessionId !== expectedReview.sessionId
      || classification.approvalReview.pageId !== expectedReview.pageId
      || classification.approvalReview.documentRevision !== expectedReview.documentRevision
    ) {
      this.#setPolicy(null)
      return staleApprovalValidation()
    }
    const sessionId = this.#sessionId
    if (!sessionId || sessionId !== expectedReview.sessionId) {
      this.#setPolicy(null)
      return staleApprovalValidation()
    }
    const result = await this.#host.validateAction({ ...resolved, owner: this.#owner!, sessionId })
    if (!result.ok) {
      this.#setPolicy(null)
      this.#clearUnavailableBinding(result.error.code)
      return { blocked: true, reason: result.error.code }
    }
    return null
  }

  act(input: BrowserCapabilityActInput, parent = new AbortController().signal, grants?: readonly DirectoryGrant[]): Promise<BrowserActResult> {
    const captured = structuredClone(input)
    const fileGrants = this.#getGrants && (input.action.kind === 'upload' || input.action.kind === 'download')
      ? (grants ?? this.#getGrants()).map(cloneGrant)
      : undefined
    const signal = AbortSignal.any([parent, this.#shutdown.signal])
    const operationId = randomUUID()
    return this.#queue(async () => {
      try {
        return await this.#act(captured, signal, operationId, fileGrants)
      }
      finally { this.#publish({ kind: 'action', operationId, phase: 'caller-settled', cancelled: signal.aborted }) }
    }, signal)
  }

  async #act(input: BrowserCapabilityActInput, signal: AbortSignal, operationId: string, grants?: DirectoryGrant[]): Promise<BrowserActResult> {
    signal.throwIfAborted()
    const resolved = this.#resolveActInputForDispatch(input)
    const state = await this.#getState()
    if (!state.ok)
      return state
    if (!resolved || state.state.pageId !== resolved.pageId)
      return targetStale()

    const prepared = await prepareBrowserFileTransfer(resolved.action, grants, signal)
    signal.throwIfAborted()
    const acquired = await this.#host.acquireControl({
      owner: this.#owner!,
      pageId: resolved.pageId,
      sessionId: state.state.sessionId,
    })
    if (!acquired.ok) {
      this.#clearUnavailableBinding(acquired.error.code)
      return acquired
    }
    const { lease } = acquired
    this.#publish({ kind: 'control', operationId, phase: 'acquired', controlEpoch: lease.controlEpoch, cancelled: signal.aborted })
    const releaseInput: BrowserReleaseControlParams = {
      owner: this.#owner!,
      controlEpoch: lease.controlEpoch,
      pageId: lease.pageId,
      sessionId: lease.sessionId,
    }
    if (lease.sessionId !== state.state.sessionId || !sameOwner(lease.owner, this.#owner)) {
      await this.#releaseControl(releaseInput, operationId, signal)
      this.#setBinding(null)
      return sessionNotFound()
    }
    if (lease.pageId !== resolved.pageId) {
      await this.#releaseControl(releaseInput, operationId, signal)
      return targetStale()
    }

    let releasePromise: Promise<void> | null = null
    const release = () => {
      releasePromise ??= this.#releaseControl(releaseInput, operationId, signal)
      return releasePromise
    }
    const onAbort = () => void release()
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      signal.throwIfAborted()
      this.#setPolicy(null)
      this.#publish({ kind: 'action', operationId, phase: 'dispatched', cancelled: signal.aborted })
      const response = this.#track(async () => {
        try {
          const result = await this.#host.act({ ...resolved, ...prepared, owner: this.#owner!, controlEpoch: lease.controlEpoch, sessionId: lease.sessionId })
          this.#publish({ kind: 'action', operationId, phase: 'response-received', accepted: result.ok, cancelled: signal.aborted })
          return result
        }
        catch {
          this.#publish({ kind: 'action', operationId, phase: 'response-unknown', cancelled: signal.aborted })
          signal.throwIfAborted()
          return {
            ok: false,
            error: { code: 'BROWSER_PAGE_FAILED', recovery: 'read_again', reason: 'HOST_UNAVAILABLE' },
            receipt: { effect: 'unknown' },
          } as const
        }
      })
      const result = await waitForAbort(response, signal)
      if (!result.ok) {
        this.#clearUnavailableBinding(result.error.code)
        return result
      }
      if (
        !this.#matchesBinding(result.state)
        || result.state.sessionId !== lease.sessionId
        || result.observation.sessionId !== lease.sessionId
      ) {
        this.#setBinding(null)
        return { ...sessionNotFound(), receipt: { effect: 'unknown' } }
      }
      if (
        result.state.pageId !== lease.pageId
        || result.observation.pageId !== result.state.pageId
      ) {
        return { ...targetStale(), receipt: { effect: 'unknown' } }
      }
      this.#setPolicy(createPolicyObservation(result.observation))
      return result
    }
    finally {
      signal.removeEventListener('abort', onAbort)
      await release()
    }
  }

  getState(): Promise<BrowserStateResult> { return this.#queue(() => this.#getState()) }

  #matchesBinding(state: BrowserStateSnapshot) {
    return state.conversationId === this.#conversationId && sameOwner(state.owner, this.#owner)
      && matchesBrowser(state.browser, this.#browser ?? { source: 'builtin' })
      && state.browser?.ephemeral === this.#browser?.ephemeral
      && (!this.#claimed || (state.sessionId === this.#claimed.sessionId && state.pageId === this.#claimed.pageId))
      && (!isExternalBrowser(state.browser) || /^https?:/.test(state.url))
      && (!!this.#getGrants || !state.url.startsWith('file:'))
  }

  async #getState(): Promise<BrowserStateResult> {
    let sessionId = this.#sessionId
    if (!sessionId) {
      if (!this.#host.findSession || !this.#owner)
        return sessionNotFound()
      const recovered = await this.#host.findSession(this.#conversationId, this.#owner)
      if (!recovered.ok)
        return recovered
      if (!this.#matchesBinding(recovered.state))
        return targetStale()
      sessionId = recovered.state.sessionId
      this.#setBinding(sessionId)
      return recovered
    }
    const result = await this.#host.getState(sessionId, this.#owner!)
    if (!result.ok) {
      this.#clearUnavailableBinding(result.error.code)
      return result
    }
    if (!this.#matchesBinding(result.state) || result.state.sessionId !== sessionId) {
      this.#setBinding(null)
      return sessionNotFound()
    }
    return result
  }

  #resolveActInput(input: BrowserCapabilityActInput): BrowserCapabilityActParams | null {
    const observation = this.#policyObservation
    if (!sameOwner(this.#owner, this.#getOwner()) || !observation)
      return null
    const pageId = input.pageId ?? observation.pageId
    const observationId = input.observationId ?? observation.observationId
    const documentRevision = input.documentRevision ?? observation.documentRevision
    if (
      observation.pageId !== pageId
      || observation.observationId !== observationId
      || observation.documentRevision !== documentRevision
    ) {
      return null
    }
    let action = input.action
    if (action.kind === 'press' && !action.ref && observation.observationContainsHumanInput) {
      const focused = [...observation.elements.values()].filter(element => element.states.includes('focused'))
      if (focused.length === 1 && !focused[0].inputMode && supportsBrowserTargetAction(focused[0], action))
        action = { ...action, ref: focused[0].ref }
    }
    const ref = getBrowserActionRef(action)
    if (ref) {
      const target = observation.elements.get(ref) ?? null
      if (!target)
        return null
      const frameId = input.frameId ?? target.frameId
      if (target.frameId !== frameId)
        return null
      return {
        action,
        documentRevision,
        frameId,
        observationId,
        pageId,
      }
    }
    return {
      action: input.action,
      documentRevision,
      ...(input.frameId ? { frameId: input.frameId } : {}),
      observationId,
      pageId,
    }
  }

  #resolveActInputForDispatch(input: BrowserCapabilityActInput): BrowserCapabilityActParams | null {
    const resolved = this.#resolveActInput(input)
    if (resolved)
      return resolved
    if (
      input.pageId === undefined
      || input.observationId === undefined
      || input.documentRevision === undefined
    ) {
      return null
    }
    const ref = getBrowserActionRef(input.action)
    if (ref && !input.frameId)
      return null
    return {
      action: input.action,
      documentRevision: input.documentRevision,
      ...(ref && input.frameId ? { frameId: input.frameId } : {}),
      observationId: input.observationId,
      pageId: input.pageId,
    }
  }

  close(): Promise<BrowserCloseResult> { return this.#queue(() => this.#close()) }

  async #close(): Promise<BrowserCloseResult> {
    const current = await this.#getState()
    if (!current.ok)
      return current
    const sessionId = current.state.sessionId
    const result = await this.#host.close(sessionId, this.#owner!)
    if (result.ok || isUnavailable(result.error.code)) {
      this.#setBinding(null)
      this.#setPolicy(null)
    }
    return result
  }

  #clearUnavailableBinding(code: BrowserErrorCode): void {
    if (isUnavailable(code)) {
      this.#setBinding(null)
      this.#setPolicy(null)
    }
  }

  async #releaseControl(input: BrowserReleaseControlParams, operationId: string, signal: AbortSignal): Promise<void> {
    try {
      const result = await this.#host.releaseControl(input)
      this.#publish({ kind: 'control', operationId, phase: result.ok ? 'released' : 'release-unknown', controlEpoch: input.controlEpoch, cancelled: signal.aborted })
      if (!result.ok)
        this.#clearUnavailableBinding(result.error.code)
    }
    catch { this.#publish({ kind: 'control', operationId, phase: 'release-unknown', controlEpoch: input.controlEpoch, cancelled: signal.aborted }) }
  }

  dispose(): Promise<void> {
    this.#disposing ??= Promise.resolve().then(async () => {
      if (this.#owner && this.#pending.size > 0)
        await this.#cancelOwner(this.#owner)
      await Promise.allSettled([...this.#pending])
      this.#setPolicy(null)
      this.#setBinding(null)
      this.#changes.dispose()
    })
    this.#shutdown.abort()
    return this.#disposing
  }

  #queue<T>(operation: () => Promise<T>, parent?: AbortSignal): Promise<T> {
    const owner = { ...this.#getOwner() }
    const signal = AbortSignal.any([this.#shutdown.signal, ...(parent ? [parent] : [])])
    const previous = this.#operationTail
    if (this.#owner && this.#pending.size > 0 && !sameOwner(owner, this.#owner))
      void this.#cancelOwner(this.#owner).catch(() => {})
    const result = this.#track(async () => {
      await previous.catch(() => {})
      signal.throwIfAborted()
      if (!sameOwner(owner, this.#getOwner()))
        throw new Error('BROWSER_TARGET_STALE')
      if (!sameOwner(owner, this.#owner)) {
        this.#owner = owner
        this.#setBinding(null)
        this.#setPolicy(null)
      }
      if (sameOwner(owner, this.#cancellation?.owner))
        throw new Error('BROWSER_CONTROL_REQUIRED')
      const onAbort = () => {
        this.#setBinding(null)
        this.#setPolicy(null)
        void this.#cancelOwner(owner).catch(() => {})
      }
      signal.addEventListener('abort', onAbort, { once: true })
      try {
        const value = await operation()
        signal.throwIfAborted()
        if (!sameOwner(owner, this.#getOwner()))
          throw new Error('BROWSER_TARGET_STALE')
        return value
      }
      finally {
        signal.removeEventListener('abort', onAbort)
        if (signal.aborted || !sameOwner(owner, this.#getOwner())) {
          this.#setBinding(null)
          this.#setPolicy(null)
          await this.#cancelOwner(owner)
        }
      }
    })
    this.#operationTail = result.then(() => {}, () => {})
    return result
  }

  #cancelOwner(owner: BrowserPageOwner): Promise<void> {
    if (this.#cancellation && sameOwner(owner, this.#cancellation.owner))
      return this.#cancellation.pending
    const pending = this.#host.cancel(this.#conversationId, owner).then((result) => {
      if (!result.ok && !isUnavailable(result.error.code))
        throw new Error(result.error.code)
    })
    this.#cancellation = { owner, pending }
    return pending
  }

  #track<T>(operation: () => Promise<T>): Promise<T> {
    if (this.#shutdown.signal.aborted)
      return Promise.reject(this.#shutdown.signal.reason)
    const pending = Promise.resolve().then(operation)
    this.#pending.add(pending)
    void pending.finally(() => this.#pending.delete(pending)).catch(() => {})
    return pending
  }

  #binding() {
    return { sessionId: this.#sessionId, pageId: this.#policyObservation?.pageId ?? null, observationId: this.#policyObservation?.observationId ?? null, documentRevision: this.#policyObservation?.documentRevision ?? null, count: this.#policyObservation?.elements.size ?? 0 }
  }

  #setBinding(sessionId: string | null): void {
    if (this.#sessionId === sessionId)
      return
    this.#sessionId = sessionId
    this.#changes.fire(copyEventSnapshot({ kind: 'binding', revision: ++this.#revision, ...this.#binding() }))
  }

  #setPolicy(observation: BrowserPolicyObservation | null): void {
    if (this.#policyObservation === observation)
      return
    this.#policyObservation = observation
    this.#changes.fire(copyEventSnapshot({ kind: 'policy', revision: ++this.#revision, ...this.#binding() }))
  }

  #publish(change: Omit<Extract<BrowserCapabilityChange, { kind: 'action' | 'control' }>, 'revision'>): void {
    this.#changes.fire(copyEventSnapshot({ ...change, revision: ++this.#revision }))
  }
}

function sameOwner(left: BrowserPageOwner | null | undefined, right: BrowserPageOwner | null | undefined): boolean {
  return !!left && !!right && sameBrowserExecution(left, right) && left.tabId === right.tabId
}

function cloneGrant(grant: DirectoryGrant): DirectoryGrant {
  return { ...grant }
}

function isUnavailable(code: BrowserErrorCode): boolean {
  return code === 'BROWSER_SESSION_EVICTED'
    || code === 'BROWSER_SESSION_NOT_FOUND'
    || code === 'BROWSER_TARGET_UNAUTHORIZED'
    || code === 'BROWSER_SOURCE_UNAVAILABLE'
    || code === 'BROWSER_TAB_GONE'
}

function sessionNotFound(): BrowserFailure {
  return {
    error: {
      code: 'BROWSER_SESSION_NOT_FOUND',
      reason: null,
      recovery: 'open_again',
    },
    ok: false,
  }
}

function targetStale(): BrowserFailure {
  return {
    error: {
      code: 'BROWSER_TARGET_STALE',
      reason: null,
      recovery: 'read_again',
    },
    ok: false,
  }
}

function staleClassification(): BrowserCapabilityActionClassificationResult {
  return { blocked: true, reason: 'BROWSER_TARGET_STALE' }
}

function createPolicyObservation(
  observation: BrowserObservation,
): BrowserPolicyObservation {
  const captured = copyEventSnapshot(observation)
  const elements = new Map(captured.elements.map(element => [
    element.ref,
    {
      ...element,
      actions: [...element.actions],
      states: [...element.states],
    },
  ]))
  return {
    dialog: captured.dialog,
    documentRevision: captured.documentRevision,
    elements,
    observationContainsHumanInput: captured.elements.some(
      element => !!element.inputMode,
    ),
    observationId: captured.observationId,
    pageId: captured.pageId,
    sessionId: captured.sessionId,
    url: captured.url,
  }
}

function browserReviewIntent(action: BrowserCapabilityActParams['action'], observation: BrowserPolicyObservation): BrowserApprovalReviewInput['intent'] {
  const { kind } = action
  switch (kind) {
    case 'upload': return { kind, paths: [...action.paths] }
    case 'batch': return { kind, fields: action.actions.map(({ ref }) => observation.elements.get(ref)?.name?.slice(0, 1024) || ref) }
    case 'dialog': return { kind, accept: action.accept }
    case 'authenticate': return { kind, submit: !!action.submitRef }
    case 'setChecked': return { kind, checked: action.checked }
    case 'press': return action.modifiers && { kind, modifiers: [...action.modifiers] }
  }
}

function createBrowserApprovalReview(
  input: BrowserCapabilityActParams,
  observation: BrowserPolicyObservation,
  target: BrowserObservedElement | null,
): BrowserApprovalReviewInput {
  const review = {
    action: browserActionDisplayKind(input.action),
    documentRevision: observation.documentRevision,
    effect: null,
    intent: browserReviewIntent(input.action, observation),
    key: input.action.kind === 'press' ? input.action.key : null,
    observationId: observation.observationId,
    origin: observation.url === 'about:blank'
      ? observation.url
      : new URL(observation.url).origin,
    pageId: observation.pageId,
    risk: 'interaction' as const,
    sessionId: observation.sessionId,
    targetName: observation.dialog?.message || target?.name || null,
    targetRole: observation.dialog?.type ?? target?.role ?? null,
  }
  return {
    ...review,
    actionDigest: createBrowserActionDigest(input, review),
  }
}

function createBrowserActionDigest(
  input: BrowserCapabilityActParams,
  review: Omit<BrowserApprovalReviewInput, 'actionDigest'>,
): string {
  return createHash('sha256').update(JSON.stringify({
    action: input.action,
    documentRevision: review.documentRevision,
    effect: review.effect,
    frameId: input.frameId ?? null,
    observationId: review.observationId,
    origin: review.origin,
    pageId: review.pageId,
    risk: review.risk,
    sessionId: review.sessionId,
    targetName: review.targetName,
    targetRole: review.targetRole,
    version: 1,
  })).digest('hex')
}

function staleApprovalValidation(): BrowserActionApprovalValidationResult {
  return { blocked: true, reason: 'BROWSER_TARGET_STALE' }
}

function waitForAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException(
      'This operation was aborted',
      'AbortError',
    ))
    signal.addEventListener('abort', onAbort, { once: true })
    void promise.then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', onAbort)
    })
  })
}
