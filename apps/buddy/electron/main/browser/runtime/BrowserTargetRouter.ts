import type { BrowserOpenParams, BrowserPageOwner, BrowserSelector, BrowserSource, BrowserTabSummary, BrowserWorkspaceParams } from '../../../../shared/browser'
import type { NetworkAuthorizer } from '../../../../shared/network/networkAuthorization'
import type { BrowserBackend, BrowserBackendInstance, BrowserBackendTarget } from './BrowserBackend'
import type { BrowserExecution } from './BrowserExecution'
import type { ReferencedPage } from './BrowserPageReferences'
import type { BrowserTaskBindings, BrowserTurn } from './BrowserTaskBindings'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { sameBrowserExecution } from '../../../../shared/browser/session'
import { BrowserHostError } from '../BrowserHostError'
import { redactBrowserDiagnosticText, redactBrowserDiagnosticUrl } from '../browserPrivacy'
import { stale, unsupported } from './BrowserExecution'
import { newBrowserTabId } from './BrowserPageResource'
import { assertSourceAllowed } from './BrowserTaskBindings'
import { assertTarget, describeBrowser, ExternalBrowserPage, nativeTargetKey } from './ExternalBrowserPage'

export type ExternalSource = Exclude<BrowserSource, 'builtin'>
export type BrowserBackendFactories = Partial<Record<ExternalSource, () => BrowserBackend>>

type UserTab = Extract<BrowserTabSummary, { reason: 'user_tab' }>
interface Candidate {
  source: ExternalSource
  native: BrowserBackendTarget
  summary: UserTab
}

function unauthorized(): never {
  throw new BrowserHostError('BROWSER_TARGET_UNAUTHORIZED', 'This browser target is not authorized for this turn')
}

function matches(instance: BrowserBackendInstance, selector: BrowserSelector) {
  return (!selector.instanceId || selector.instanceId === instance.instanceId)
    && (selector.generation === undefined || selector.generation === instance.generation)
}

/** Discovery is opt-in. Private backend handles never become tool-supplied routing keys. */
export class BrowserTargetRouter {
  readonly #factories: BrowserBackendFactories
  readonly #backends = new Map<ExternalSource, BrowserBackend>()
  readonly #opportunities = new Map<BrowserTurn, Map<string, Candidate>>()
  readonly #pages = new Map<string, ExternalBrowserPage>()
  readonly #attaching = new Map<string, ExternalBrowserPage>()
  readonly #launching = new WeakMap<ExternalBrowserPage, PromiseWithResolvers<void>>()
  readonly #retiring = new Map<ExternalBrowserPage, Promise<void>>()
  readonly #turns: BrowserTaskBindings
  readonly #execution: BrowserExecution
  readonly #maxPages: number
  readonly #hasCapacity: () => boolean
  #disposed = false

  constructor(factories: BrowserBackendFactories, turns: BrowserTaskBindings, execution: BrowserExecution, hasCapacity: () => boolean, maxPages = 16) {
    this.#factories = factories
    this.#hasCapacity = hasCapacity
    this.#turns = turns
    this.#execution = execution
    this.#maxPages = maxPages
  }

  get usage() {
    return { count: this.#pages.size + this.#attaching.size + this.#retiring.size, retiring: this.#retiring.size > 0 }
  }

  #backend(source: ExternalSource) {
    if (this.#disposed)
      stale()
    const backend = this.#backends.get(source) ?? this.#factories[source]?.()
    if (!backend || backend.source !== source)
      throw new BrowserHostError('BROWSER_SOURCE_UNAVAILABLE', 'This browser is unavailable')
    this.#backends.set(source, backend)
    return backend
  }

  #interactive(conversationId: string, owner: BrowserPageOwner, source: ExternalSource) {
    const turn = this.#turns.interactive(conversationId, owner)
    assertSourceAllowed(turn, source)
    if (!turn.authorize)
      unauthorized()
    return turn
  }

  #block(turn: BrowserTurn, source: ExternalSource, error: unknown) {
    if (error instanceof BrowserHostError && ['BROWSER_PERMISSION_DENIED', 'BROWSER_TARGET_UNAUTHORIZED'].includes(error.code))
      turn.blockedSources.add(source)
  }

  #claimed(key: string) {
    return [...this.#pages.values(), ...this.#attaching.values(), ...this.#retiring.keys()].some(page => page.nativeKey === key)
  }

  async #discard(candidate: Candidate) {
    await this.#backends.get(candidate.source)?.discard?.(candidate.native)
  }

  async #select(source: ExternalSource, signal: AbortSignal, limit: number) {
    signal.throwIfAborted()
    const backend = this.#backend(source)
    const targets = await backend.list(signal)
    const result: Candidate[] = []
    const keys = new Set<string>()
    try {
      signal.throwIfAborted()
      if (this.#backends.get(source) !== backend)
        stale()
      for (const target of targets) {
        assertTarget(target)
        const key = nativeTargetKey(source, target)
        if (this.#claimed(key) || keys.has(key))
          throw new BrowserHostError('BROWSER_IN_USE', 'This browser target is already attached')
        keys.add(key)
        const browser = describeBrowser(source, target)
        const summary: UserTab = {
          tabId: newBrowserTabId(),
          browser,
          title: redactBrowserDiagnosticText(target.title).slice(0, 512),
          url: redactBrowserDiagnosticUrl(target.url),
          visible: target.visible,
          workState: 'idle',
          status: 'ready',
          reason: 'user_tab',
          canControl: false,
          target: { browser, sessionId: randomUUID(), pageId: randomUUID(), documentVersion: 0, locationRevision: 0, controlEpoch: 0 },
        }
        result.push({ source, native: { ...target }, summary })
        if (result.length > limit)
          throw new BrowserHostError('BROWSER_SESSION_LIMIT_REACHED', 'Too many browser candidates')
      }
      return result
    }
    catch (error) {
      await Promise.allSettled(targets.map(async target => backend.discard?.(target)))
      throw error
    }
  }

  async selectForUser(source: ExternalSource, signal: AbortSignal): Promise<ReferencedPage[]> {
    const candidates = await this.#select(source, signal, this.#maxPages)
    const backend = this.#backends.get(source)
    if (!backend)
      stale()
    return candidates.map(candidate => ({
      browser: candidate.summary.browser!,
      summary: candidate.summary,
      native: candidate.native,
      current: () => this.#backends.get(source) === backend && !!backend.isCurrent?.(candidate.native),
      discard: async () => backend.discard?.(candidate.native),
    }))
  }

  async discover(input: Extract<BrowserWorkspaceParams, { action: 'discover' }>, signal?: AbortSignal): Promise<BrowserTabSummary[]> {
    const selector = input.browser
    if (!selector || selector.source === 'builtin')
      unsupported()
    const { source, instanceId } = selector
    const turn = this.#interactive(input.conversationId, input.owner, source)
    const opportunities = this.#opportunities.get(turn) ?? new Map<string, Candidate>()
    this.#opportunities.set(turn, opportunities)
    const match = (candidate: Candidate) => candidate.source === source && matches(candidate.native, selector)
    if (input.tabId) {
      const candidate = opportunities.get(input.tabId)
      if (!candidate || !match(candidate))
        unauthorized()
      return [candidate.summary]
    }
    if (instanceId) {
      const matching = [...opportunities.values()].filter(match)
      if (!matching.length)
        unauthorized()
      return matching.map(({ summary }) => summary)
    }
    const lifetime = signal ? AbortSignal.any([signal, turn.lifetime.signal]) : turn.lifetime.signal
    lifetime.throwIfAborted()
    for (const [id, candidate] of opportunities) {
      if (match(candidate)) {
        opportunities.delete(id)
        await this.#discard(candidate)
      }
    }
    try {
      assertSourceAllowed(turn, source)
      const result = await this.#select(source, lifetime, this.#maxPages - opportunities.size)
      assertSourceAllowed(turn, source)
      if (this.#opportunities.get(turn) !== opportunities)
        stale()
      for (const candidate of result)
        opportunities.set(candidate.summary.tabId, candidate)
      return result.map(({ summary }) => summary)
    }
    catch (error) {
      this.#block(turn, source, error)
      throw error
    }
  }

  async claim(input: Extract<BrowserWorkspaceParams, { action: 'claim' }>, authorize: NetworkAuthorizer | undefined, signal?: AbortSignal, reference?: ReferencedPage) {
    const source = input.target.browser?.source
    if (!source || source === 'builtin')
      unauthorized()
    const turn = this.#interactive(input.conversationId, input.owner, source)
    const candidates = this.#opportunities.get(turn)
    const candidate = reference?.native
      ? { source, native: reference.native, summary: reference.summary }
      : candidates?.get(input.tabId)
    if (!candidate || source !== candidate.source || !isDeepStrictEqual(input.target, candidate.summary.target))
      stale()
    candidates?.delete(input.tabId)
    if (this.#claimed(nativeTargetKey(source, candidate.native)))
      throw new BrowserHostError('BROWSER_IN_USE', 'This browser target is already attached')
    try {
      if (!authorize)
        unauthorized()
      const page = await this.#attach(turn, source, { ...input.owner, tabId: input.tabId }, signal, { ...candidate, authorize })
      return [page.summary()]
    }
    catch (error) {
      await this.#discard(candidate)
      throw error
    }
  }

  async create(input: BrowserOpenParams, signal?: AbortSignal) {
    const selector = input.browser
    if (!selector || selector.source === 'builtin' || input.target.kind !== 'url' || !input.owner.tabId)
      unsupported()
    const { source } = selector
    const turn = this.#interactive(input.conversationId, input.owner, source)
    let instance: BrowserBackendInstance | undefined
    if (selector.instanceId) {
      const candidates: BrowserBackendInstance[] = [...this.#opportunities.get(turn)?.values() ?? []].filter(item => item.source === source).map(item => item.native)
      for (const page of this.#pages.values()) {
        if (page.binding.source !== source || page.binding.turn !== turn)
          continue
        const { browser } = page.snapshot()
        if (browser)
          candidates.push(browser)
      }
      const available = candidates.filter(item => matches(item, selector))
      if (!available.length)
        unauthorized()
      if (new Set(available.map(item => item.generation)).size > 1)
        throw new BrowserHostError('BROWSER_TARGET_AMBIGUOUS', 'Select a specific browser instance generation')
      instance = { instanceId: selector.instanceId, generation: available[0].generation }
    }
    return this.#attach(turn, source, { ...input.owner, tabId: input.owner.tabId }, signal, undefined, instance)
  }

  async #attach(turn: BrowserTurn, source: ExternalSource, owner: BrowserPageOwner & { tabId: string }, signal?: AbortSignal, candidate?: Candidate & { authorize: NetworkAuthorizer }, instance?: BrowserBackendInstance) {
    signal?.throwIfAborted()
    if (!this.#hasCapacity())
      throw new BrowserHostError('BROWSER_SESSION_LIMIT_REACHED', 'Browser page limit reached')
    if ([...this.#pages.values(), ...this.#attaching.values()].some(page => page.tabId === owner.tabId))
      throw new BrowserHostError('BROWSER_IN_USE', 'The selected task tab already exists')
    const backend = this.#backend(source)
    if (!candidate && !backend.create)
      unsupported()
    const sessionId = candidate?.summary.target.sessionId ?? randomUUID()
    const page = new ExternalBrowserPage({
      sessionId,
      pageId: candidate?.summary.target.pageId ?? randomUUID(),
      owner,
      turn,
      source,
      original: candidate?.native,
      revoke: resource => this.#retire(resource, false),
    })
    this.#attaching.set(sessionId, page)
    const cancel = () => page.stop()
    signal?.addEventListener('abort', cancel, { once: true })
    try {
      const context = page.context()
      if (candidate)
        await page.authorizeClaim(candidate.authorize)
      context.assertCurrent()
      const attached = candidate
        ? await backend.attach({ ...candidate.native }, context)
        : await backend.create!(instance, {
            ...context,
            onLaunch: () => {
              context.assertCurrent()
              this.#launching.set(page, Promise.withResolvers<void>())
            },
          })
      page.bind(attached)
      context.assertCurrent()
      if (this.#backends.get(source) !== backend || this.#attaching.get(sessionId) !== page)
        stale()
      if (instance && !matches(attached.state(), { ...instance, source }))
        stale()
      if (!candidate && (!attached.capabilities.network || !attached.navigate))
        unsupported()
      page.snapshot()
      this.#pages.set(sessionId, page)
      return page
    }
    catch (error) {
      this.#block(turn, source, error)
      page.stop()
      await page.detach(!candidate && page.temporary)
      throw error
    }
    finally {
      this.#attaching.delete(sessionId)
      this.#launching.get(page)?.resolve()
      this.#launching.delete(page)
      signal?.removeEventListener('abort', cancel)
    }
  }

  get(sessionId: string) {
    return this.#pages.get(sessionId)
  }

  find(conversationId: string, owner: BrowserPageOwner) {
    const page = [...this.#pages.values()].find(item => item.tabId === owner.tabId)
    if (page) {
      this.#turns.require(conversationId, owner)
      if (page.conversationId !== conversationId)
        unauthorized()
      page.assertOwner(owner)
    }
    return page
  }

  list(conversationId: string, owner: BrowserPageOwner) {
    const tabs: BrowserTabSummary[] = []
    for (const page of this.#pages.values()) {
      if (page.conversationId !== conversationId || !sameBrowserExecution(page.owner, owner))
        continue
      try {
        tabs.push(page.summary())
      }
      catch {
        this.#retire(page, false)
      }
    }
    return tabs
  }

  async release(page: ExternalBrowserPage, close = false) {
    if (close && page.creator !== 'agent')
      throw new BrowserHostError('BROWSER_CONTROL_REQUIRED', 'A user-owned tab cannot be closed')
    return this.#retire(page, close)
  }

  #retire(page: ExternalBrowserPage, close: boolean) {
    const retiring = this.#retiring.get(page)
    if (retiring)
      return retiring
    const { sessionId } = page.state
    page.stop()
    this.#pages.delete(sessionId)
    // Before consent there is no process. After launch, #attach owns cleanup until bind or failure.
    if (page.creator === 'agent')
      this.#attaching.delete(sessionId)
    const launch = this.#launching.get(page)
    const task = this.#execution.revoke(sessionId).finally(() => launch?.promise ?? page.detach(close))
    this.#retiring.set(page, task)
    void task.then(() => this.#retiring.delete(page), () => {})
    return task
  }

  async cancel(conversationId: string, owner: BrowserPageOwner) {
    const page = this.find(conversationId, owner) ?? [...this.#attaching.values()].find(item => item.conversationId === conversationId
      && item.tabId === owner.tabId && sameBrowserExecution(item.owner, owner))
    if (!page)
      return false
    await this.#retire(page, page.temporary)
    return true
  }

  finish(turn?: BrowserTurn) {
    const tasks: Promise<void>[] = []
    for (const [binding, candidates] of this.#opportunities) {
      if (turn && binding !== turn)
        continue
      this.#opportunities.delete(binding)
      for (const candidate of candidates.values())
        tasks.push(this.#discard(candidate))
    }
    // Aborting the turn may have started a backend detach before finish reaches the router.
    for (const page of [...this.#pages.values(), ...this.#attaching.values(), ...this.#retiring.keys()]) {
      if (!turn || page.binding.turn === turn)
        tasks.push(this.#retire(page, page.temporary))
    }
    return Promise.allSettled(tasks)
  }

  async revoke(source: ExternalSource) {
    const backend = this.#backends.get(source)
    this.#backends.delete(source)
    for (const candidates of this.#opportunities.values()) {
      for (const [key, candidate] of candidates) {
        if (candidate.source === source)
          candidates.delete(key)
      }
    }
    const pages = [...this.#pages.values(), ...this.#attaching.values(), ...this.#retiring.keys()].filter(page => page.binding.source === source)
    await Promise.allSettled(pages.map(page => this.#retire(page, false)))
    await backend?.dispose()
    for (const page of pages)
      this.#retiring.delete(page)
  }

  disconnect() {
    const pending = this.finish()
    return Promise.allSettled([pending, ...[...this.#backends.keys()].map(source => this.revoke(source))])
  }

  async dispose() {
    this.#disposed = true
    await this.disconnect()
  }
}
