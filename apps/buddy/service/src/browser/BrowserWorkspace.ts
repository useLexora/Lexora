import type { BrowserTabSummary } from '../../../shared/browser/results'
import type { BrowserWorkspaceParams } from '../../../shared/browser/session'
import type { ApplicationDiagnosticReporter } from '../../../shared/diagnostics/applicationDiagnostic'
import type { BuddyCapabilityContext } from '../agent/extensions/BuddyCapability'
import type { BrowserCapabilityServiceOptions } from './BrowserCapabilityService'
import { randomUUID } from 'node:crypto'
import { BrowserCapabilityService } from './BrowserCapabilityService'
import { observeBrowserCapabilityDiagnostics } from './observeBrowserCapabilityDiagnostics'

export interface BrowserWorkspaceOptions extends BrowserCapabilityServiceOptions {
  getTurn?: BuddyCapabilityContext['getTurn']
  report?: ApplicationDiagnosticReporter
}

interface ActiveTurn {
  owner: BrowserWorkspaceParams['owner']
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

  async #request(owner: ActiveTurn['owner'], action: BrowserWorkspaceParams['action']) {
    const { host, conversationId } = this.#options
    if (!host.workspace)
      throw new Error('BROWSER_HOST_UNAVAILABLE')
    const result = await host.workspace({ action, conversationId, owner })
    if (!result.ok)
      throw result.error
    return result.tabs
  }

  async list() {
    let current = this.#active
    let tabs: BrowserTabSummary[]
    if (!current) {
      if (!this.#options.getTurn)
        throw new Error('RUN_CONTEXT_UNAVAILABLE')
      const { onRelease, ...turn } = this.#options.getTurn()
      const owner = { ...this.#options.getOwner(), turn }
      current = { owner, pages: new Map(), actions: new Map(), ready: this.#request(owner, 'begin') }
      this.#active = current
      onRelease.add(() => this.dispose())
      tabs = await current.ready
    }
    else {
      await current.ready
      tabs = await this.#request(current.owner, 'list')
    }
    if (current !== this.#active)
      throw new Error('RUN_CONTEXT_UNAVAILABLE')
    return tabs
  }

  async resolve(kind: 'open' | 'use' | 'classify' | 'act', requested?: string, callId?: string) {
    const tabs = await this.list()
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
          : target.reason === 'user_controlled' || target.reason === 'user_tab' ? 'BROWSER_HUMAN_INPUT_REQUIRED' : 'BROWSER_CONTROL_REQUIRED'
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
    await Promise.allSettled([...current.pages.values()].map(page => page.dispose()))
    await current.ready.catch(() => {})
    await this.#request(current.owner, 'finish')
  }
}
