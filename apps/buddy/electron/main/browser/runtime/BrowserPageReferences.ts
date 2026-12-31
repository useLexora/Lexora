import type { BrowserDescriptor, BrowserSource, BrowserTabSummary, BrowserWorkspaceParams } from '../../../../shared/browser'
import type { BrowserBackendTarget } from './BrowserBackend'
import type { BrowserTurn } from './BrowserTaskBindings'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { BrowserHostError } from '../BrowserHostError'
import { stale } from './BrowserExecution'
import { assertSourceAllowed } from './BrowserTaskBindings'

export type BrowserOriginalTab = Extract<BrowserTabSummary, { reason: 'user_tab' }>

export interface ReferencedPage {
  browser: BrowserDescriptor
  summary: BrowserOriginalTab
  native?: BrowserBackendTarget
  originalTabId?: string
  current: () => boolean
  discard?: () => Promise<void>
}

interface Reference extends ReferencedPage {
  conversationId: string
  expires: number
  timer: NodeJS.Timeout
  turn?: BrowserTurn
}

const REFERENCE_TTL_MS = 120_000

/** Short-lived user intent, not a grant. An approved claim still has to bind the exact live document. */
export class BrowserPageReferences {
  readonly #pending = new Map<string, Reference>()

  issue(conversationId: string, page: ReferencedPage) {
    if (this.#pending.size >= 64) {
      const [oldest] = this.#pending.keys()
      this.#drop(oldest)
    }
    const referenceId = randomUUID()
    const timer = setTimeout(() => this.#drop(referenceId), REFERENCE_TTL_MS)
    timer.unref()
    this.#pending.set(referenceId, { ...page, conversationId, expires: Date.now() + REFERENCE_TTL_MS, timer })
    const { tabId, title } = page.summary
    return { tabId, title, referenceId, browser: page.browser, origin: new URL(page.summary.url).origin }
  }

  isCurrent(referenceId: string, conversationId: string): boolean {
    const reference = this.#pending.get(referenceId)
    if (!reference || reference.conversationId !== conversationId || reference.expires <= Date.now())
      return false
    try {
      return reference.current()
    }
    catch {
      return false
    }
  }

  resolve(input: Extract<BrowserWorkspaceParams, { action: 'discover' | 'claim' }>, turn: BrowserTurn) {
    const id = input.referenceId
    const reference = id && this.#pending.get(id)
    if (!id || !reference || reference.expires <= Date.now() || reference.summary.tabId !== input.tabId)
      stale()
    if (reference.conversationId !== turn.conversationId || (reference.turn && reference.turn !== turn))
      throw new BrowserHostError('BROWSER_TARGET_UNAUTHORIZED', 'The page reference belongs to another task')
    assertSourceAllowed(turn, reference.browser.source)
    if (!this.isCurrent(id, turn.conversationId)) {
      this.#drop(id)
      stale()
    }
    if (input.action === 'discover') {
      const selector = input.browser
      if (reference.browser.source !== (selector?.source ?? 'builtin')
        || (selector?.instanceId && selector.instanceId !== reference.browser.instanceId)
        || (selector?.generation !== undefined && selector.generation !== reference.browser.generation)) {
        stale()
      }
      reference.turn = turn
    }
    else {
      if (reference.turn !== turn || !isDeepStrictEqual(input.target, reference.summary.target))
        stale()
      this.#pending.delete(id)
      clearTimeout(reference.timer)
    }
    return reference
  }

  discard(conversationId: string, referenceIds: readonly string[]) {
    for (const id of referenceIds) {
      const entry = this.#pending.get(id)
      if (entry?.conversationId === conversationId && !entry.turn)
        this.#drop(id)
    }
  }

  clear(source?: BrowserSource, turn?: BrowserTurn) {
    for (const [id, reference] of this.#pending) {
      if ((!source || reference.browser.source === source) && (!turn || reference.turn === turn))
        this.#drop(id)
    }
  }

  #drop(id: string) {
    const entry = this.#pending.get(id)
    if (!entry)
      return
    clearTimeout(entry.timer)
    this.#pending.delete(id)
    void entry.discard?.().catch(() => {})
  }
}
