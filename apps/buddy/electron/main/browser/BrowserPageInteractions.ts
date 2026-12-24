import type { DownloadItem, HandlerDetails, WindowOpenHandlerResponse } from 'electron'
import type { BrowserAction } from '../../../shared/browser'
import type { BrowserNoticeKind } from '../../../shared/browser/browserDesktopApi'
import type { BrowserFileTransfer, BrowserUploadFile } from '../../../shared/browser/browserFileTransfer'
import type { BrowserActionOutcome } from '../../../shared/browser/results'
import type { BrowserNetworkAuthorization } from './BrowserNetworkAuthorization'
import type { BrowserSessionState } from './BrowserPageSession'
import { randomUUID } from 'node:crypto'
import { BrowserDownloadsAgent } from './BrowserDownloadsAgent'
import { browserUploadFiles } from './browserFileTransfer'
import { BrowserHostError } from './BrowserHostError'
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
  #action?: { epoch: number, origin?: string, popup: 'pending' | 'armed' | 'closed', outcome?: BrowserActionOutcome }
  #lastNotice = 0
  #agentDownload?: BrowserDownloadsAgent
  #upload?: { origin: string, lifetime: AbortSignal, controller: AbortController, network: BrowserNetworkAuthorization }

  constructor(state: BrowserSessionState, handlers: BrowserInteractionHandlers, publish: () => void) {
    this.#state = state
    this.#handlers = handlers
    this.#publish = publish
  }

  beginAction(canOpen: boolean) {
    this.#activation = undefined
    this.#action = { epoch: this.#state.controlEpoch, origin: URL.parse(this.#state.url)?.origin, popup: canOpen ? 'pending' : 'closed' }
  }

  armPopup() {
    if (this.#action?.popup === 'pending')
      this.#action.popup = 'armed'
  }

  get outcome() {
    return this.#action?.outcome
  }

  endAction() {
    this.#agentDownload?.cancel()
    this.#action = undefined
  }

  get agentDownload() {
    return this.#agentDownload
  }

  get hasSelection() {
    return !!this.#upload && !this.#upload.lifetime.aborted
  }

  async authorizeUpload(url: URL, initiator?: string) {
    const selection = this.#upload
    const current = () => this.hasSelection && this.#upload === selection && URL.parse(this.#state.url)?.origin === initiator
      && (this.#state.controller === 'agent' || this.#state.workState === 'working')
    if (!selection || selection.origin !== initiator || !current())
      return false
    await selection.network.authorizeUpload(url, selection.lifetime)
    return current()
  }

  #clearSelection() {
    this.#upload?.controller.abort()
    this.#upload = undefined
  }

  async transfer(
    action: BrowserAction,
    transfer: BrowserFileTransfer | undefined,
    network: BrowserNetworkAuthorization,
    assertControl: () => void,
    upload: (files: BrowserUploadFile[], origin: string, arm: () => void) => Promise<unknown>,
    download: (arm: () => void) => Promise<unknown>,
    bytes?: Uint8Array,
  ): Promise<void> {
    const current = this.#action
    const source = browserNavigationTarget(this.#state.url)
    if (!current || !source || !transfer || action.kind !== transfer.kind || this.#agentDownload)
      throw new BrowserHostError('BROWSER_PERMISSION_DENIED', 'File transfer is unavailable')
    const { origin } = new URL(source)
    const scope = network.transferScope
    const signal = AbortSignal.any([scope.signal, scope.lifetime])
    const assertCurrent = () => {
      signal.throwIfAborted()
      assertControl()
      if (this.#action !== current || current.epoch !== this.#state.controlEpoch || this.#state.controller !== 'agent'
        || URL.parse(this.#state.url)?.origin !== origin) {
        throw new BrowserHostError('BROWSER_TARGET_STALE', 'File transfer target changed', 'DOCUMENT_CHANGED')
      }
    }
    assertCurrent()
    await network.authorize(origin, transfer.kind, signal)
    assertCurrent()
    if (action.kind === 'upload' && transfer.kind === 'upload') {
      const files = browserUploadFiles(action.paths, transfer, bytes)
      const controller = new AbortController()
      const selection = { origin, network, controller, lifetime: AbortSignal.any([scope.lifetime, controller.signal]) }
      try {
        await upload(files, origin, () => {
          assertCurrent()
          this.#clearSelection()
          this.#upload = selection
        })
        if (this.#upload !== selection)
          throw new BrowserHostError('BROWSER_TARGET_STALE', 'File input changed', 'DOCUMENT_CHANGED')
        current.outcome = { kind: 'uploaded', filenames: files.map(file => file.name) }
      }
      catch (error) {
        if (this.#upload === selection)
          this.#clearSelection()
        throw error
      }
      return
    }
    if (transfer.kind !== 'download' || bytes)
      throw new BrowserHostError('BROWSER_PERMISSION_DENIED', 'Download destination is unavailable')
    const pending = this.#agentDownload = new BrowserDownloadsAgent(transfer, origin, signal, assertCurrent)
    try {
      current.outcome = await pending.run(download)
    }
    finally {
      this.#agentDownload = undefined
    }
  }

  clearActivation() {
    this.#activation = undefined
  }

  committed() {
    if (this.#action)
      this.#action.popup = 'closed'
    this.clearActivation()
    this.#agentDownload?.cancel()
    this.#clearSelection()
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
      const unsupportedPopup = disposition === 'new-window' && (
        (details.frameName !== '' && details.frameName !== '_blank')
        || URL.parse(url)?.origin !== action?.origin
      )
      if (action?.popup !== 'armed' || action.outcome || action.epoch !== this.#state.controlEpoch
        || !action.origin || action.origin !== URL.parse(this.#state.url)?.origin
        || blank || postBody || unsupportedPopup || url.length > 4_096) {
        return this.blocked('popup-blocked')
      }
      action.popup = 'closed'
    }
    else if (!this.#takeActivation(false)?.origin) {
      return this.blocked('popup-blocked')
    }
    return this.#handlers.openWindow(details, agent)
  }

  download(item: DownloadItem): boolean {
    if (this.#agentDownload)
      return this.#agentDownload.accept(item)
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
