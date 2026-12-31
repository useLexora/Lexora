import type { BrowserCapability, BrowserSelector, BrowserStateSnapshot, BrowserTabSummary, BrowserWorkspaceParams } from '../../../shared/browser'
import type { ApplicationDiagnosticReporter } from '../../../shared/diagnostics/applicationDiagnostic'
import type { BuddyCapabilityContext } from '../agent/extensions/BuddyCapability'
import type { BuddyToolClassificationResult } from '../approvals/toolClassification'
import type { BrowserCapabilityServiceOptions } from './BrowserCapabilityService'
import type { BrowserBoundTab, BrowserOriginalTab } from './browserTarget'
import type { BrowserUseInput } from './browserToolContract'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { sameBrowserExecution } from '../../../shared/browser/session'
import { BrowserCapabilityService } from './BrowserCapabilityService'
import { isExternalBrowser, matchesBrowser, requireBoundTab, requireCapability, selectBrowserTarget, targetError } from './browserTarget'
import { observeBrowserCapabilityDiagnostics } from './observeBrowserCapabilityDiagnostics'

export interface BrowserWorkspaceOptions extends BrowserCapabilityServiceOptions {
  authorizeNetwork?: BuddyCapabilityContext['authorizeNetwork']
  getTurn?: BuddyCapabilityContext['getTurn']
  report?: ApplicationDiagnosticReporter
}

interface ActiveTurn {
  owner: BrowserWorkspaceParams['owner']
  allowUserTabs: boolean
  lifetime: AbortController
  signal: AbortSignal
  ready: Promise<void>
  tabs: Map<string, BrowserTabSummary>
  pages: Map<string, BrowserCapabilityService>
  uses: Map<string, { input: BrowserUseInput, tab: BrowserOriginalTab | BrowserBoundTab }>
  actions: Map<string, { tabId: string, observationId: string | null }>
}

function temporarilyBlocked(tab: BrowserTabSummary) {
  return !tab.canControl && (tab.reason === 'user_controlled' || tab.reason === 'busy')
}

export class BrowserWorkspace {
  #active?: ActiveTurn
  readonly #options: BrowserWorkspaceOptions

  constructor(options: BrowserWorkspaceOptions) {
    this.#options = options
  }

  async #request(input: BrowserWorkspaceParams, signal?: AbortSignal) {
    const { host } = this.#options
    const { action, owner } = input
    if (!host.workspace)
      targetError('BROWSER_SOURCE_UNAVAILABLE')
    const authorize = this.#options.authorizeNetwork
    const result = await host.workspace(input, signal, action === 'begin' && authorize
      ? async (url, operation, requestSignal) => {
        if (this.#active?.owner !== owner || this.#options.getOwner().runId !== owner.runId)
          throw new Error('RUN_CONTEXT_UNAVAILABLE')
        await authorize({ toolName: 'lexora_browser_open', toolCallId: randomUUID(), transient: true, url, operation, signal: requestSignal })
      }
      : undefined)
    signal?.throwIfAborted()
    if (!result.ok)
      throw result.error
    if (!this.#options.linuxWorkspace)
      return result.tabs
    return result.tabs.map((tab): BrowserTabSummary => {
      if (!('url' in tab) || !tab.url.startsWith('file:'))
        return tab
      const { tabId, visible, workState } = tab
      return { tabId, visible, workState, canControl: false, reason: 'unavailable' }
    })
  }

  #current(turn: ActiveTurn) {
    const info = this.#options.getTurn?.()
    return this.#active === turn && !!info && !turn.signal.aborted && !info.signal.aborted
      && turn.allowUserTabs === info.allowUserTabs
      && sameBrowserExecution(turn.owner, { ...this.#options.getOwner(), turn: info })
  }

  async #turn() {
    const { conversationId, getTurn } = this.#options
    let current = this.#active
    if (!current) {
      if (!getTurn)
        throw new Error('RUN_CONTEXT_UNAVAILABLE')
      const { onRelease, signal: runSignal, allowUserTabs, branchId, generation } = getTurn()
      runSignal.throwIfAborted()
      const owner = { ...this.#options.getOwner(), turn: { branchId, generation } }
      const lifetime = new AbortController()
      const signal = AbortSignal.any([runSignal, lifetime.signal])
      const tabs = new Map<string, BrowserTabSummary>()
      current = {
        owner,
        allowUserTabs,
        lifetime,
        signal,
        tabs,
        pages: new Map(),
        actions: new Map(),
        uses: new Map(),
        ready: this.#request({ conversationId, owner, action: 'begin', ...(allowUserTabs && { allowUserTabs: true }) }, signal)
          .then((initial) => {
            for (const tab of initial)
              tabs.set(tab.tabId, tab)
          }),
      }
      this.#active = current
      onRelease.add(async () => {
        if (this.#active === current)
          await this.dispose()
      })
    }
    await current.ready
    if (!this.#current(current))
      targetError('BROWSER_TARGET_STALE')
    return current
  }

  async #discover(turn: ActiveTurn, target: { browser?: BrowserSelector, tabId?: string, referenceId?: string }, signal?: AbortSignal) {
    if (!turn.allowUserTabs)
      targetError('BROWSER_TARGET_UNAUTHORIZED')
    const { browser, tabId, referenceId } = target
    if (browser?.source === 'builtin' && !matchesBrowser(undefined, browser))
      targetError('BROWSER_TARGET_STALE')
    const found = await this.#request({
      conversationId: this.#options.conversationId,
      owner: turn.owner,
      action: 'discover',
      ...(browser && { browser: browser.source === 'builtin' ? { source: 'builtin' as const } : browser }),
      ...(tabId && { tabId }),
      ...(referenceId && { referenceId }),
    }, signal ? AbortSignal.any([signal, turn.signal]) : turn.signal)
    const requested = browser ?? { source: 'builtin' }
    const matches = found.filter(tab => (!tabId || tabId === tab.tabId) && matchesBrowser(tab.browser, requested))
    for (const [id, tab] of turn.tabs) {
      if ('target' in tab && (!tabId || tabId === id) && matchesBrowser(tab.browser, requested))
        turn.tabs.delete(id)
    }
    for (const tab of matches)
      turn.tabs.set(tab.tabId, tab)
    return matches
  }

  async #refresh(turn: ActiveTurn, tabId?: string) {
    const tabs = await this.#request({ conversationId: this.#options.conversationId, owner: turn.owner, action: 'list' }, turn.signal)
    // A handback check must not replace unrelated targets frozen for approval.
    if (tabId)
      turn.tabs.delete(tabId)
    else
      turn.tabs.clear()
    for (const tab of tabs) {
      if (!tabId || tab.tabId === tabId)
        turn.tabs.set(tab.tabId, tab)
    }
    return tabs
  }

  async list(browser?: BrowserSelector, signal?: AbortSignal) {
    const started = !!this.#active
    const turn = await this.#turn()
    const tabs = isExternalBrowser(browser)
      ? await this.#discover(turn, { browser }, signal)
      : started ? await this.#refresh(turn) : [...turn.tabs.values()]
    return tabs.filter(tab => matchesBrowser(tab.browser, browser) && (turn.allowUserTabs || (!('target' in tab) && !(tab.canControl && tab.userTab) && !isExternalBrowser(tab.browser))))
      .map((tab) => {
        if (!('target' in tab))
          return tab
        const { target: _target, reason: _reason, ...summary } = tab
        return { ...summary, canClaim: true as const, original: true as const }
      })
  }

  async classifyUse(input: BrowserUseInput, callId: string, signal: AbortSignal): Promise<BuddyToolClassificationResult> {
    const turn = await this.#turn()
    turn.uses.delete(callId)
    signal.throwIfAborted()
    const { tabId } = input
    const known = tabId && turn.tabs.get(tabId)
    const original = input.action === 'use' && (input.intent === 'original' || (input.intent === 'auto' && tabId))
    const discover = original && (input.referenceId || !known)
    if (!discover && known && temporarilyBlocked(known))
      await this.#refresh(turn, known.tabId)
    const tabs = discover ? await this.#discover(turn, input, signal) : [...turn.tabs.values()]
    const tab = selectBrowserTarget(tabs, input)
    if ((!tab.canControl || isExternalBrowser(tab.browser) || tab.userTab) && !turn.allowUserTabs)
      targetError('BROWSER_TARGET_UNAUTHORIZED')
    requireCapability(tab.browser, 'observe')
    const frozen = structuredClone({ input, tab })
    const validateBeforeExecution = async () => {
      if (signal.aborted || !this.#current(turn) || !isDeepStrictEqual(frozen.tab, turn.tabs.get(tab.tabId)) || !isDeepStrictEqual(frozen.input, input))
        return { blocked: true as const, reason: 'BROWSER_TARGET_STALE' }
      turn.uses.set(callId, frozen)
      return null
    }
    if (tab.canControl)
      return { access: 'read', validateBeforeExecution }
    const { pageId, sessionId, documentVersion } = tab.target
    return {
      access: 'interaction',
      validateBeforeExecution,
      approval: {
        kind: 'browser',
        summary: isExternalBrowser(tab.browser) ? 'Read the page selected by the user in the external browser' : 'Take control of the requested original browser tab',
        browser: {
          action: 'claim',
          actionDigest: createHash('sha256').update(JSON.stringify(['claim', tab.tabId, tab.target, input.action === 'use' && input.referenceId])).digest('hex'),
          documentRevision: documentVersion,
          effect: null,
          key: null,
          observationId: randomUUID(),
          origin: new URL(tab.url).origin,
          pageId,
          risk: 'interaction',
          sessionId,
          targetName: tab.title || null,
          targetRole: null,
        },
      },
    }
  }

  async use(input: BrowserUseInput, callId: string, signal?: AbortSignal) {
    const turn = await this.#turn()
    const plan = turn.uses.get(callId)
    turn.uses.delete(callId)
    if (!plan || !isDeepStrictEqual(plan.input, input) || !isDeepStrictEqual(plan.tab, turn.tabs.get(plan.tab.tabId)))
      targetError('BROWSER_TARGET_STALE')
    const { tab } = plan
    if (tab.canControl)
      return this.#page(turn, tab.tabId, tab)
    const [claimed] = await this.#request({
      conversationId: this.#options.conversationId,
      owner: turn.owner,
      action: 'claim',
      tabId: tab.tabId,
      target: tab.target,
      ...(plan.input.action === 'use' && plan.input.referenceId && { referenceId: plan.input.referenceId }),
    }, signal ? AbortSignal.any([signal, turn.signal]) : turn.signal)
    if (!claimed?.canControl || !claimed.userTab || claimed.tabId !== tab.tabId || !this.#current(turn)
      || claimed.browser?.ephemeral || !matchesBrowser(claimed.browser, tab.browser ?? { source: 'builtin' })) {
      targetError('BROWSER_TARGET_STALE')
    }
    turn.tabs.set(tab.tabId, claimed)
    return this.#page(turn, tab.tabId, claimed, tab.target)
  }

  async resolve(kind: 'open' | 'use' | 'classify' | 'act', options: { tabId?: string, callId?: string, capability?: BrowserCapability, browser?: BrowserSelector }) {
    const { tabId: requested, callId, capability, browser } = options
    const turn = await this.#turn()
    if (kind === 'open') {
      if (isExternalBrowser(browser) && !turn.allowUserTabs)
        targetError('BROWSER_TARGET_UNAUTHORIZED')
      return this.#page(turn, `t${randomUUID().replaceAll('-', '').slice(0, 12)}`)
    }
    // Handback and new popups can predate the next list. Never reselect a target at action dispatch.
    if (requested && kind !== 'act') {
      const cached = turn.tabs.get(requested)
      if (cached ? temporarilyBlocked(cached) : kind === 'use')
        await this.#refresh(turn, requested)
    }
    const bound = requested ? [turn.tabs.get(requested)] : [...turn.tabs.values()].filter(tab => tab.canControl)
    if (bound.length > 1)
      targetError('BROWSER_TAB_REQUIRED')
    const tab = requireBoundTab(bound[0])
    if ((isExternalBrowser(tab.browser) || tab.userTab) && !turn.allowUserTabs)
      targetError('BROWSER_TARGET_UNAUTHORIZED')
    if (capability)
      requireCapability(tab.browser, capability)
    if ((capability === 'close' && tab.userTab) || (capability === 'release' && !tab.userTab))
      targetError('BROWSER_CAPABILITY_UNAVAILABLE')
    const { tabId } = tab
    const observationId = turn.pages.get(tabId)?.snapshot.observationId ?? null
    if (callId && kind === 'classify')
      turn.actions.set(callId, { tabId, observationId })
    if (callId && kind === 'act') {
      const approvedTab = turn.actions.get(callId)
      turn.actions.delete(callId)
      if (approvedTab?.tabId !== tabId || approvedTab.observationId !== observationId)
        targetError('BROWSER_TARGET_STALE')
    }
    return this.#page(turn, tabId, tab)
  }

  #page(turn: ActiveTurn, tabId: string, tab?: BrowserBoundTab, claimed?: BrowserOriginalTab['target']) {
    const owner = { ...turn.owner, tabId }
    let service = turn.pages.get(tabId)
    if (!service) {
      service = new BrowserCapabilityService({ ...this.#options, getOwner: () => owner }, tab?.browser, claimed)
      if (this.#options.report)
        observeBrowserCapabilityDiagnostics(service, this.#options.report)
      turn.pages.set(tabId, service)
    }
    return { service, owner, tabId, browser: tab?.browser, original: !!tab?.userTab, newlyClaimed: !!claimed }
  }

  opened(tabId: string, state: BrowserStateSnapshot) {
    const turn = this.#active
    if (!turn || !this.#current(turn) || !turn.pages.has(tabId))
      targetError('BROWSER_TARGET_STALE')
    const { browser, visible, title, status, url } = state
    turn.tabs.set(tabId, { tabId, browser, visible, title, status, url, canControl: true, workState: 'working' })
  }

  async manage(action: 'release' | 'show', tabId: string, signal?: AbortSignal) {
    const turn = await this.#turn()
    const tab = requireBoundTab(turn.tabs.get(tabId))
    if (!turn.allowUserTabs)
      targetError('BROWSER_TARGET_UNAUTHORIZED')
    requireCapability(tab.browser, action)
    if (action === 'release' && !tab.userTab)
      targetError('BROWSER_CAPABILITY_UNAVAILABLE')
    await this.#request({ conversationId: this.#options.conversationId, owner: turn.owner, action, tabId }, signal ? AbortSignal.any([signal, turn.signal]) : turn.signal)
    if (action === 'release')
      await this.forget(tabId)
  }

  async forget(tabId: string) {
    const current = this.#active
    const page = current?.pages.get(tabId)
    current?.tabs.delete(tabId)
    current?.pages.delete(tabId)
    await page?.dispose()
  }

  async dispose() {
    const current = this.#active
    if (!current)
      return
    this.#active = undefined
    current.lifetime.abort()
    await Promise.allSettled([...current.pages.values()].map(page => page.dispose()))
    await current.ready.catch(() => {})
    await this.#request({ conversationId: this.#options.conversationId, owner: current.owner, action: 'finish' })
  }
}
