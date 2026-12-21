import type { DownloadItem, HandlerDetails, WindowOpenHandlerResponse } from 'electron'
import type { BrowserNoticeKind } from '../../../shared/browser/browserDesktopApi'
import type { BrowserActionOutcome } from '../../../shared/browser/results'
import type { BrowserSessionState } from './BrowserPageSession'
import { randomUUID } from 'node:crypto'
import { browserNavigationTarget } from './BrowserSecurityPolicy'

export interface BrowserInteractionHandlers {
  openWindow?: (details: HandlerDetails, agent: boolean) => WindowOpenHandlerResponse
  openExternal?: (url: string) => void
  download?: (item: DownloadItem) => void
}

interface Activation {
  epoch: number
  time: number
  origin: string
  target?: string
}

export class BrowserPageInteractions {
  readonly #state: BrowserSessionState
  readonly #handlers: BrowserInteractionHandlers
  readonly #publish: () => void
  #activation?: Activation
  #action?: { epoch: number, canOpen: boolean, outcome?: BrowserActionOutcome }
  #lastNotice = 0

  constructor(state: BrowserSessionState, handlers: BrowserInteractionHandlers, publish: () => void) {
    this.#state = state
    this.#handlers = handlers
    this.#publish = publish
  }

  beginAction(canOpen: boolean) {
    this.#activation = undefined
    this.#action = { epoch: this.#state.controlEpoch, canOpen }
  }

  get outcome() {
    return this.#action?.outcome
  }

  endAction() {
    this.#action = undefined
  }

  clearActivation() {
    this.#activation = undefined
  }

  committed() {
    this.clearActivation()
    delete this.#state.notice
  }

  activate(target?: string, source = this.#state.url) {
    const { controller, workState, visible, controlEpoch } = this.#state
    if (controller !== 'human' || workState === 'working' || (!visible && !target))
      return
    const origin = browserNavigationTarget(source) ? new URL(source).origin : ''
    this.#activation = { epoch: controlEpoch, origin, time: Date.now(), target }
  }

  #takeActivation(download: boolean) {
    const activation = this.#activation
    const { controlEpoch, controller, workState, visible } = this.#state
    if (!activation || activation.epoch !== controlEpoch || controller !== 'human' || workState === 'working')
      return
    if (activation.target && !download)
      return
    this.clearActivation()
    if ((!activation.target && !visible) || Date.now() - activation.time > (download ? 15_000 : 2_000))
      return
    return activation
  }

  blocked(reason: BrowserNoticeKind) {
    const action = this.#action
    if (action && action.epoch === this.#state.controlEpoch) {
      action.outcome ??= { kind: 'blocked', reason, requiresUser: reason === 'download-blocked' }
    }
    if (this.#state.visible && (this.#state.notice?.kind !== reason || Date.now() - this.#lastNotice > 3_000)) {
      this.#lastNotice = Date.now()
      this.#state.notice = { id: randomUUID(), kind: reason }
      this.#publish()
    }
    return { action: 'deny' } as const
  }

  opened(tabId: string) {
    if (this.#action)
      this.#action.outcome = { kind: 'opened-tab', tabId }
  }

  external(url: string): boolean {
    if (!/^(?:mailto|tel):/i.test(url) || url.length > 2_048 || !this.#handlers.openExternal)
      return false
    if (!this.#takeActivation(false)?.origin)
      this.blocked('unsupported-link')
    else
      this.#handlers.openExternal(url)
    return true
  }

  open(details: HandlerDetails): WindowOpenHandlerResponse {
    const { url, disposition, postBody } = details
    if (this.external(url))
      return { action: 'deny' }
    const blank = url === '' || url === 'about:blank'
    if (!blank && (!browserNavigationTarget(url) || url.length > 32_768))
      return this.blocked('unsupported-link')
    if (!this.#handlers.openWindow || disposition === 'other' || !browserNavigationTarget(this.#state.url))
      return this.blocked('popup-blocked')

    const agent = this.#state.controller === 'agent'
    if (agent) {
      const action = this.#action
      if (!action?.canOpen || action.outcome || action.epoch !== this.#state.controlEpoch
        || blank || postBody || disposition === 'new-window' || url.length > 4_096) {
        return this.blocked('popup-blocked')
      }
      action.canOpen = false
    }
    else if (!this.#takeActivation(false)?.origin) {
      return this.blocked('popup-blocked')
    }
    return this.#handlers.openWindow(details, agent)
  }

  download(item: DownloadItem): boolean {
    const activation = this.#takeActivation(true)
    if (activation && this.#handlers.download) {
      const url = item.getURL()
      const initiator = item.getInitiatorOrigin()
      const sameOrigin = !!activation.origin && initiator === activation.origin
      const matches = activation.target
        ? (!initiator || sameOrigin) && item.getURLChain().includes(activation.target)
        : sameOrigin
      const blob = sameOrigin && url.startsWith('blob:') && URL.parse(url)?.origin === activation.origin
      if (matches && (browserNavigationTarget(url) || blob)) {
        try {
          this.#handlers.download(item)
          return true
        }
        catch {}
      }
    }
    this.blocked('download-blocked')
    return false
  }
}
