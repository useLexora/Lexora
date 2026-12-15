import type { BrowserTabSummary } from '../../../shared/browser/results'
import type { BrowserWorkspaceParams } from '../../../shared/browser/session'
import type { ApplicationDiagnosticReporter } from '../../../shared/diagnostics/applicationDiagnostic'
import type { BuddyCapabilityContext } from '../agent/extensions/BuddyCapability'
import type { BuddyToolClassificationResult } from '../approvals/toolClassification'
import type { BrowserCapabilityServiceOptions } from './BrowserCapabilityService'
import { createHash, randomUUID } from 'node:crypto'
import { BrowserCapabilityService } from './BrowserCapabilityService'
import { observeBrowserCapabilityDiagnostics } from './observeBrowserCapabilityDiagnostics'

export interface BrowserWorkspaceOptions extends BrowserCapabilityServiceOptions {
  authorizeNetwork?: BuddyCapabilityContext['authorizeNetwork']
  getTurn?: BuddyCapabilityContext['getTurn']
  report?: ApplicationDiagnosticReporter
}

type UserTab = Extract<BrowserTabSummary, { reason: 'user_tab' }>

interface ActiveTurn {
  candidates: Map<string, UserTab>
  claims: Map<string, UserTab>
  owner: BrowserWorkspaceParams['owner']
  lifetime: AbortController
  signal: AbortSignal
  ready: Promise<BrowserTabSummary[]>
  pages: Map<string, BrowserCapabilityService>
  actions: Map<string, { tabId: string, observationId: string | null }>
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
      throw new Error('BROWSER_HOST_UNAVAILABLE')
    const authorize = this.#options.authorizeNetwork
    const result = await host.workspace(input, signal, action === 'begin' && authorize
      ? async (url, operation, requestSignal) => {
        if (this.#active?.owner !== owner || this.#options.getOwner().runId !== owner.runId)
          throw new Error('RUN_CONTEXT_UNAVAILABLE')
        await authorize({ toolName: 'lexora_browser_open', toolCallId: randomUUID(), transient: true, url, operation, signal: requestSignal })
      }
      : undefined)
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

  async #list() {
    const { conversationId } = this.#options
    let current = this.#active
    let tabs: BrowserTabSummary[]
    if (!current) {
      if (!this.#options.getTurn)
        throw new Error('RUN_CONTEXT_UNAVAILABLE')
      const { onRelease, signal: runSignal, allowUserTabs, ...turn } = this.#options.getTurn()
      const owner = { ...this.#options.getOwner(), turn }
      const lifetime = new AbortController()
      const signal = AbortSignal.any([runSignal, lifetime.signal])
      current = {
        owner,
        lifetime,
        signal,
        pages: new Map(),
        actions: new Map(),
        candidates: new Map(),
        claims: new Map(),
        ready: this.#request({ conversationId, owner, action: 'begin', ...(allowUserTabs && { allowUserTabs: true }) }, signal),
      }
      this.#active = current
      onRelease.add(() => this.dispose())
      tabs = await current.ready
    }
    else {
      await current.ready
      tabs = await this.#request({ conversationId, owner: current.owner, action: 'list' }, current.signal)
    }
    if (current !== this.#active)
      throw new Error('RUN_CONTEXT_UNAVAILABLE')
    return tabs
  }

  async list() {
    const tabs = await this.#list()
    const turn = this.#active
    if (!turn)
      throw new Error('RUN_CONTEXT_UNAVAILABLE')
    turn.candidates.clear()
    return tabs.map((tab) => {
      if (!('target' in tab))
        return tab
      turn.candidates.set(tab.tabId, tab)
      const { target: _target, ...summary } = tab
      return { ...summary, canClaim: true as const }
    })
  }

  classifyClaim(tabId: string, callId: string): BuddyToolClassificationResult {
    const turn = this.#active
    const tab = turn?.candidates.get(tabId)
    if (!turn || !tab)
      return { blocked: true, reason: 'BROWSER_TAB_REQUIRED' }
    turn.claims.set(callId, tab)
    const { pageId, sessionId, documentVersion } = tab.target
    return {
      access: 'interaction',
      approval: {
        kind: 'browser',
        summary: 'Take control of a user-opened browser tab',
        browser: {
          action: 'claim',
          actionDigest: createHash('sha256').update(JSON.stringify(['claim', tabId, tab.target])).digest('hex'),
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

  async claim(tabId: string, callId: string, signal?: AbortSignal) {
    const turn = this.#active
    const tab = turn?.claims.get(callId)
    turn?.claims.delete(callId)
    if (!turn || tab?.tabId !== tabId)
      throw Object.assign(new Error('Browser target changed'), { code: 'BROWSER_TARGET_STALE' })
    const [claimed] = await this.#request({
      conversationId: this.#options.conversationId,
      owner: turn.owner,
      action: 'claim',
      tabId,
      target: tab.target,
    }, signal ? AbortSignal.any([signal, turn.signal]) : turn.signal)
    if (!claimed?.canControl || !claimed.userTab || claimed.tabId !== tabId || this.#active !== turn)
      throw Object.assign(new Error('Browser tab unavailable'), { code: 'BROWSER_TAB_GONE' })
    turn.candidates.delete(tabId)
    return claimed
  }

  async resolve(kind: 'open' | 'use' | 'classify' | 'act', requested?: string, callId?: string) {
    const tabs = await this.#list()
    const current = this.#active
    if (!current)
      throw new Error('RUN_CONTEXT_UNAVAILABLE')
    let tabId = requested
    if (kind === 'open') {
      tabId = `t${randomUUID().replaceAll('-', '').slice(0, 12)}`
    }
    else {
      if (!tabId && tabs.length > 1)
        throw Object.assign(new Error('Specify tabId'), { code: 'BROWSER_TAB_REQUIRED' })
      tabId ??= tabs[0]?.tabId
      const target = tabs.find(tab => tab.tabId === tabId)
      if (!tabId || !target)
        throw Object.assign(new Error('Browser tab unavailable'), { code: 'BROWSER_TAB_GONE' })
      if (!target.canControl) {
        const code = target.reason === 'busy'
          ? 'BROWSER_IN_USE'
          : target.reason === 'user_controlled' ? 'BROWSER_HUMAN_INPUT_REQUIRED' : 'BROWSER_CONTROL_REQUIRED'
        throw Object.assign(new Error('Task tab is not controllable'), { code })
      }
      if (callId && kind === 'classify')
        current.actions.set(callId, { tabId, observationId: current.pages.get(tabId)?.snapshot.observationId ?? null })
      if (callId && kind === 'act') {
        const approvedTab = current.actions.get(callId)
        current.actions.delete(callId)
        if (approvedTab?.tabId !== tabId || approvedTab.observationId !== current.pages.get(tabId)?.snapshot.observationId)
          throw Object.assign(new Error('Browser target changed'), { code: 'BROWSER_TARGET_STALE' })
      }
    }
    const owner = { ...current.owner, tabId }
    let service = current.pages.get(tabId)
    if (!service) {
      service = new BrowserCapabilityService({ ...this.#options, getOwner: () => owner })
      if (this.#options.report)
        observeBrowserCapabilityDiagnostics(service, this.#options.report)
      current.pages.set(tabId, service)
    }
    return { service, owner, tabId }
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
