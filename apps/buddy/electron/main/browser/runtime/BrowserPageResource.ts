import type { BrowserPageOwner, BrowserReleaseControlParams } from '../../../../shared/browser'
import { randomUUID } from 'node:crypto'
import { sameBrowserExecution } from '../../../../shared/browser/session'
import { BrowserHostError } from '../BrowserHostError'

interface BrowserResourceState {
  sessionId: string
  pageId: string
  owner?: BrowserPageOwner
  conversationId: string | null
  controller: 'human' | 'agent'
  controlEpoch: number
  workState?: 'working' | 'user_controlled'
  visible: boolean
  background?: boolean
  url: string
}

export function newBrowserTabId() {
  return `t${randomUUID().replaceAll('-', '').slice(0, 12)}`
}

/** Creation, task attachment, presentation and short-lived input control are separate axes. */
export abstract class BrowserPageResource<State extends BrowserResourceState = BrowserResourceState> {
  readonly state: State
  readonly #tabId: string
  readonly creator: 'agent' | 'user'
  #retention: 'return' | 'temporary' | 'retained'
  manualTaskId?: string
  manualClaim?: { conversationId: string, owner: BrowserPageOwner }
  hasFormDraft = false
  documentVersion = 0
  locationRevision = 0
  actionTail = Promise.resolve()
  abstract get attached(): boolean

  constructor(state: State, tabId = state.owner?.tabId ?? newBrowserTabId()) {
    this.state = state
    this.#tabId = tabId
    this.creator = state.owner ? 'agent' : 'user'
    this.#retention = !state.owner ? 'return' : state.owner.turn ? 'temporary' : 'retained'
  }

  retain() {
    if (this.#retention === 'temporary')
      this.#retention = 'retained'
  }

  get retention() {
    if (this.#retention === 'temporary' && this.hasFormDraft && this.attached && /^https?:/.test(this.state.url))
      return 'draft'
    return this.#retention
  }

  get temporary(): boolean {
    return this.retention === 'temporary'
  }

  get tabId() {
    return this.manualClaim?.owner.tabId ?? this.#tabId
  }

  get owner() {
    return this.state.owner ?? this.manualClaim?.owner
  }

  get conversationId() {
    return this.manualClaim?.conversationId ?? this.state.conversationId
  }

  assertOwner(owner?: BrowserPageOwner) {
    if (!sameBrowserExecution(this.owner, owner) || this.owner?.tabId !== owner?.tabId)
      throw new BrowserHostError('BROWSER_CONTROL_REQUIRED', 'Browser page belongs to another execution')
    if (this.state.workState === 'user_controlled')
      throw new BrowserHostError('BROWSER_USER_CONTROLLED', 'Return control before continuing')
  }

  advanceControlEpoch() {
    if (this.state.controlEpoch >= Number.MAX_SAFE_INTEGER)
      throw new BrowserHostError('BROWSER_PAGE_FAILED', 'Browser control epoch is exhausted')
    this.state.controlEpoch += 1
  }

  assertControl(input: Pick<BrowserReleaseControlParams, 'controlEpoch' | 'pageId'>) {
    if (this.state.pageId !== input.pageId)
      throw new BrowserHostError('BROWSER_TARGET_STALE', 'Browser page identity changed')
    if (this.state.controller !== 'agent' || this.state.controlEpoch !== input.controlEpoch)
      throw new BrowserHostError('BROWSER_CONTROL_REQUIRED', 'Browser agent control is required')
  }

  async enqueueAction() {
    const predecessor = this.actionTail
    const next = Promise.withResolvers<void>()
    this.actionTail = next.promise
    await predecessor
    return next.resolve
  }
}
