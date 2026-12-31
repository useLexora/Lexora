import type { BrowserCapability, BrowserDescriptor, BrowserObservation, BrowserPageOwner, BrowserSource, BrowserStateSnapshot, BrowserTabSummary } from '../../../../shared/browser'
import type { BrowserBackendCapabilities, BrowserBackendContext, BrowserBackendPage, BrowserBackendTarget } from './BrowserBackend'
import type { BrowserExecutionPage, BrowserRequest } from './BrowserExecution'
import type { BrowserTurn } from './BrowserTaskBindings'
import { browserDescriptorSchema, browserObservationSchema, browserStateSnapshotSchema, getBrowserActionRef, supportsBrowserTargetAction } from '../../../../shared/browser'
import { browserUrlSchema } from '../../../../shared/browser/primitives'
import { BrowserHostError } from '../BrowserHostError'
import { BrowserNetworkAuthorization } from '../BrowserNetworkAuthorization'
import { redactBrowserDiagnosticText, redactBrowserDiagnosticUrl } from '../browserPrivacy'
import { stale, unsupported } from './BrowserExecution'
import { BrowserPageResource } from './BrowserPageResource'

const privateActions = new Set(['fillPassword', 'authenticate', 'upload', 'download'])

function safeActions(capabilities?: BrowserBackendCapabilities) {
  return capabilities?.actions.filter(kind => !privateActions.has(kind) && (kind === 'wait' || capabilities.network)) ?? []
}

export function describeBrowser(source: BrowserSource, target: BrowserBackendTarget, page?: BrowserBackendPage): BrowserDescriptor {
  const { instanceId, generation } = target
  const support = page?.capabilities ?? target.capabilities
  const capabilities: BrowserCapability[] = ['observe']
  if (!support?.ephemeral)
    capabilities.push('release')
  if (support?.read?.length && (!page || page.read))
    capabilities.push('read')
  if (support?.screenshot && (!page || page.readScreenshot))
    capabilities.push('screenshot')
  if (page?.show && !support?.ephemeral)
    capabilities.push('show')
  if (!page || (page.act && page.validateAction))
    capabilities.push(...safeActions(support))
  return browserDescriptorSchema.parse({ source, instanceId, generation, capabilities, ...(support?.ephemeral && { ephemeral: true }) })
}

function assertUrl(url: string) {
  if (!browserUrlSchema.safeParse(url).success)
    throw new BrowserHostError('BROWSER_NAVIGATION_BLOCKED', 'External tabs must use HTTP or HTTPS')
  const parsed = new URL(url)
  if (parsed.username || parsed.password)
    throw new BrowserHostError('BROWSER_NAVIGATION_BLOCKED', 'Credentials are not valid browser targets')
  return parsed
}

export function assertTarget(target: BrowserBackendTarget, allowBlank = false) {
  if (!target.tabId || !target.documentId)
    stale()
  if (!allowBlank || target.url !== 'about:blank')
    assertUrl(target.url)
}

export function nativeTargetKey(source: BrowserSource, target: BrowserBackendTarget) {
  return JSON.stringify([source, target.instanceId, target.generation, target.tabId])
}

export interface BrowserAttachment {
  sessionId: string
  pageId: string
  owner: BrowserPageOwner & { tabId: string }
  turn: BrowserTurn
  source: BrowserSource
  original?: BrowserBackendTarget
  revoke: (page: ExternalBrowserPage) => void
}

interface ExternalPageState {
  sessionId: string
  pageId: string
  owner?: BrowserPageOwner
  conversationId: string
  url: string
  visible: boolean
  background: boolean
  controller: 'human' | 'agent'
  controlEpoch: number
  workState: 'working' | 'user_controlled'
}

export class ExternalBrowserPage extends BrowserPageResource<ExternalPageState> {
  readonly binding: BrowserAttachment
  readonly lifetime = new AbortController()
  readonly #network = new BrowserNetworkAuthorization()
  #page?: BrowserBackendPage
  #target?: BrowserBackendTarget
  #observation?: Pick<BrowserObservation, 'observationId' | 'documentRevision' | 'elements'>
  #dispatched?: string
  #detached = false

  constructor(binding: BrowserAttachment) {
    const { turn, original, owner, sessionId, pageId } = binding
    super({
      sessionId,
      pageId,
      conversationId: turn.conversationId,
      ...(!original && { owner }),
      url: original?.url ?? 'about:blank',
      visible: original?.visible ?? false,
      background: !original,
      controller: 'human',
      controlEpoch: 0,
      workState: 'working',
    }, owner.tabId)
    this.binding = binding
    if (original)
      this.manualClaim = { conversationId: turn.conversationId, owner }
    this.#network.requireAgentAuthorization()
    if (turn.authorize)
      this.#network.continueDuringTurn(turn.authorize)
  }

  get attached() {
    return !!this.#page && !this.lifetime.signal.aborted
  }

  get canRelease() {
    return this.attached && !this.#page?.capabilities.ephemeral
  }

  get nativeKey() {
    const target = this.#target ?? this.binding.original
    return target && nativeTargetKey(this.binding.source, target)
  }

  authorizeClaim(authorize: BrowserRequest['authorize']) {
    const original = this.binding.original ?? stale()
    const context = this.context()
    // Only the exact selected URL belongs to this tool. The driver keeps the turn-scoped context.
    return this.#network.run(authorize, context.signal, () => context.authorize(original.url), () => {})
  }

  bind(page: BrowserBackendPage) {
    this.#page = page
    const target = page.state()
    assertTarget(target, this.creator === 'agent')
    const { source, original } = this.binding
    if (original && (nativeTargetKey(source, original) !== nativeTargetKey(source, target)
      || original.documentId !== target.documentId || original.url !== target.url)) {
      stale()
    }
    this.#target = { ...target }
    this.#refresh()
  }

  #refresh() {
    const { source, original } = this.binding
    const current = this.#page?.state() ?? stale()
    assertTarget(current, this.creator === 'agent')
    if (nativeTargetKey(source, current) !== this.nativeKey)
      stale()
    const previous = this.#target ?? stale()
    if (current.documentId !== previous.documentId || current.url !== previous.url) {
      this.#observation = undefined
      if (original)
        stale()
      if (current.documentId !== previous.documentId) {
        this.documentVersion++
        this.hasFormDraft = false
      }
      this.locationRevision++
    }
    this.#target = { ...current }
    this.state.url = current.url
    this.state.visible = current.visible
    return current
  }

  #assertAlive() {
    if (this.lifetime.signal.aborted || this.binding.turn.lifetime.signal.aborted)
      throw new BrowserHostError('BROWSER_CONTROL_REQUIRED', 'This browser attachment has ended')
  }

  context(request?: BrowserRequest): BrowserBackendContext {
    const signal = AbortSignal.any([this.lifetime.signal, this.binding.turn.lifetime.signal, ...(request?.signal ? [request.signal] : [])])
    let dispatched = false
    const revision = this.locationRevision
    const assertCurrent = () => {
      this.#assertAlive()
      signal.throwIfAborted()
      if (this.#page)
        this.#refresh()
      if (request && !dispatched && revision !== this.locationRevision)
        stale()
    }
    return {
      sessionId: this.state.sessionId,
      pageId: this.state.pageId,
      signal,
      assertCurrent,
      authorize: async (url, operation, parent, options) => {
        this.#assertAlive()
        if (operation && operation !== 'access')
          unsupported()
        assertUrl(url)
        const combined = parent ? AbortSignal.any([parent, signal]) : signal
        combined.throwIfAborted()
        try {
          await this.#network.authorize(url, 'access', combined, options)
        }
        catch {
          combined.throwIfAborted()
          throw new BrowserHostError('BROWSER_NAVIGATION_BLOCKED', 'Network authorization failed', 'NETWORK_POLICY_BLOCKED')
        }
        combined.throwIfAborted()
        this.#assertAlive()
      },
      onDispatch: () => {
        assertCurrent()
        if (!dispatched) {
          dispatched = true
          this.#dispatched = this.#observation?.observationId
          this.#observation = undefined
        }
      },
      revoke: (reason) => {
        if (this.lifetime.signal.aborted)
          return
        if (reason === 'user_controlled') {
          this.retain()
          this.state.workState = 'user_controlled'
          this.state.background = false
        }
        this.binding.revoke(this)
      },
    }
  }

  #verifyObservation(input: Pick<BrowserObservation, 'documentRevision' | 'observationId'>) {
    if (input.observationId === this.#dispatched || input.observationId !== this.#observation?.observationId || input.documentRevision !== this.#observation.documentRevision)
      stale()
  }

  #remember(observation: BrowserObservation) {
    if (observation.sessionId !== this.state.sessionId || observation.pageId !== this.state.pageId || observation.observationId === this.#dispatched
      || redactBrowserDiagnosticUrl(observation.url) !== redactBrowserDiagnosticUrl(this.state.url)) {
      stale()
    }
    const allowed = new Set<string>(safeActions(this.#page?.capabilities))
    const parsed = browserObservationSchema.parse({
      ...observation,
      url: redactBrowserDiagnosticUrl(observation.url),
      title: redactBrowserDiagnosticText(observation.title).slice(0, 512),
      elements: observation.elements.map(element => ({
        ...element,
        ...(element.inputMode && { inputMode: 'human' }),
        actions: element.inputMode ? [] : element.actions.filter(action => allowed.has(action)),
      })),
    })
    this.#observation = { observationId: parsed.observationId, documentRevision: parsed.documentRevision, elements: parsed.elements }
    return parsed
  }

  snapshot(): BrowserStateSnapshot {
    this.#assertAlive()
    const target = this.#refresh()
    const browser = describeBrowser(this.binding.source, target, this.#page)
    if (this.creator === 'agent' && this.#page?.close)
      browser.capabilities.push('close')
    const url = target.url === 'about:blank' ? undefined : assertUrl(target.url)
    const { pageId, sessionId, conversationId, controller, controlEpoch, workState } = this.state
    return browserStateSnapshotSchema.parse({
      browser,
      owner: this.owner,
      pageId,
      sessionId,
      conversationId,
      controller,
      controlEpoch,
      workState,
      status: url ? 'ready' : 'idle',
      profileMode: 'default',
      error: null,
      visible: target.visible,
      title: redactBrowserDiagnosticText(target.title).slice(0, 512),
      url: redactBrowserDiagnosticUrl(target.url),
      canGoBack: false,
      canGoForward: false,
      security: url ? { kind: url.protocol === 'https:' ? 'secure' : 'insecure', origin: url.origin } : { kind: 'blank', origin: null },
    })
  }

  summary(): BrowserTabSummary {
    const { browser, title, url, status, visible } = this.snapshot()
    return { browser, title, url, status, visible, tabId: this.tabId, workState: 'working', canControl: true, ...(this.creator === 'user' && { userTab: true }) }
  }

  execution(owner: BrowserPageOwner | undefined, pageId: string): BrowserExecutionPage {
    this.assertOwner(owner)
    this.#assertAlive()
    if (this.state.pageId !== pageId)
      stale()
    const page = this.#page ?? stale()
    const { capabilities } = page
    const backend: BrowserBackendPage = {
      get capabilities() {
        return { ...page.capabilities, actions: safeActions(page.capabilities) }
      },
      state: () => this.#refresh(),
      acquire: async (context) => {
        const lease = await page.acquire(context)
        try {
          context.assertCurrent()
          lease.assertCurrent()
          this.advanceControlEpoch()
          this.state.controller = 'agent'
        }
        catch (error) {
          await lease.release()
          throw error
        }
        return {
          assertCurrent: () => lease.assertCurrent(),
          release: async () => {
            this.advanceControlEpoch()
            this.state.controller = 'human'
            await lease.release()
          },
        }
      },
      observe: async (input, context) => {
        const result = await page.observe(input, context)
        context.assertCurrent()
        return this.#remember(result)
      },
      read: page.read && (async (input, context) => {
        if (input.target)
          this.#verifyObservation(input.target)
        const content = await page.read!(input, context)
        if (content.sessionId !== input.sessionId || content.pageId !== input.pageId || !capabilities.read?.includes(content.mode))
          stale()
        return { ...content, title: redactBrowserDiagnosticText(content.title).slice(0, 512), url: redactBrowserDiagnosticUrl(content.url) }
      }),
      readScreenshot: page.readScreenshot && ((input, context) => {
        this.#verifyObservation(input)
        return page.readScreenshot!(input, context)
      }),
      validateAction: page.validateAction && (async (input, context) => {
        this.#verifyObservation(input)
        const actions = input.action.kind === 'batch' ? input.action.actions : [input.action]
        for (const action of actions) {
          const ref = getBrowserActionRef(action)
          if (!ref)
            continue
          const target = this.#observation?.elements.find(item => item.ref === ref && item.frameId === input.frameId)
          if (!target || !supportsBrowserTargetAction(target, action))
            stale()
        }
        await page.validateAction!(input, context)
        this.#verifyObservation(input)
      }),
      act: page.act && (async (input, context) => {
        this.#verifyObservation(input)
        const result = await page.act!(input, { ...context, onDispatch: () => {
          context.onDispatch()
          if (!capabilities.ephemeral && ['fill', 'type', 'batch', 'setChecked', 'select'].includes(input.action.kind))
            this.hasFormDraft = true
        } })
        context.assertCurrent()
        if (result.outcome && result.outcome.kind !== 'blocked')
          unsupported()
        return { ...result, observation: result.observation && this.#remember(result.observation) }
      }),
      navigate: capabilities.network && page.navigate ? (url, context, until) => page.navigate!(url, context, until) : undefined,
      show: page.show && (context => page.show!(context)),
      invalidate: () => page.invalidate(),
      detach: () => page.detach(),
    }
    return {
      backend,
      context: request => this.context(request),
      controlEpoch: () => this.state.controlEpoch,
      state: () => this.snapshot(),
      onReleaseFailure: () => this.binding.revoke(this),
      withNetwork: (request, run) => this.#network.run(request.authorize, this.context(request).signal, async () => {
        const context = this.context(request)
        const before = this.#refresh()
        if (before.url !== 'about:blank')
          await context.authorize(before.url)
        this.#assertAlive()
        const result = await run()
        const after = this.#refresh()
        if (after.url !== before.url && after.url !== 'about:blank')
          await context.authorize(after.url)
        this.#assertAlive()
        return result
      }, () => {}),
    }
  }

  async show() {
    const context = this.context()
    context.assertCurrent()
    if (!this.#page?.show || this.#page.capabilities.ephemeral)
      unsupported()
    this.retain()
    this.state.background = false
    await this.#page.show(context)
    context.assertCurrent()
  }

  stop() {
    this.lifetime.abort()
    this.#network.dispose()
    this.#observation = undefined
  }

  async detach(close: boolean) {
    if (this.#detached || !this.#page)
      return
    this.#detached = true
    try {
      this.#page.invalidate()
      if (close && this.creator === 'agent') {
        if (!this.#page.close)
          unsupported()
        await this.#page.close()
      }
    }
    finally {
      await this.#page.detach()
    }
  }
}
