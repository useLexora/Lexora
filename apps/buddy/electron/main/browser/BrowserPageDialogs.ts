import type { WebContents, WebFrameMain } from 'electron'
import type { BrowserAction } from '../../../shared/browser/actions'
import type { BrowserDialog } from '../../../shared/browser/browserDialog'
import type { BrowserDebugger } from './BrowserDebugger'
import type { BrowserPage } from './BrowserPageSession'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import process from 'node:process'
import { z } from 'zod'
import { browserDialogSchema } from '../../../shared/browser/browserDialog'
import { cdpFrameTreeNodeSchema } from './browserCdpSchemas'
import { BrowserHostError } from './BrowserHostError'
import { redactBrowserDiagnosticText, SENSITIVE_FIELD_PATTERN } from './browserPrivacy'

const NATIVE_DIALOG = '-run-dialog'
const DIALOG_TTL_MS = 15_000
const openingSchema = z.object({
  frameId: z.string().min(1),
  hasBrowserHandler: z.literal(true),
  type: browserDialogSchema.shape.type,
  message: z.string(),
  url: z.string(),
})

type DialogAction = Extract<BrowserAction, { kind: 'dialog' }>
type DialogPage = Pick<BrowserPage, 'debugger' | 'getURL' | 'isDestroyed' | 'on' | 'off'> & Partial<Pick<WebContents, 'mainFrame'>>
type DialogReply = (accept: boolean, input: string) => void
type NativeHandler = (details: { frame: WebFrameMain, dialogType: string, messageText: string }, reply: DialogReply) => void
type NativeEvents = Pick<EventEmitter, 'on' | 'off' | 'rawListeners'>

interface HeldDialog {
  dialog: BrowserDialog
  frame: WebFrameMain
  url: string
  reply: DialogReply
  timer: ReturnType<typeof setTimeout>
}

function safeMessage(text: string): string | undefined {
  if (!text || text.length > 240 || !/\p{L}/u.test(text) || !/^[\p{L}\p{M} .,?!'’。！？、，-]+$/u.test(text))
    return
  const normalized = text.normalize('NFKC')
  if (/\S\.\S|[a-z]{18,}|secret|session|passcode|bearer|credential|cookie|authorization|\b(?:pin|key|auth|code|nonce)\b|凭据|密文|授权码/i.test(normalized))
    return
  if (SENSITIVE_FIELD_PATTERN.test(normalized.replace(/([a-z])([A-Z])/g, '$1 $2')))
    return
  if (redactBrowserDiagnosticText(normalized) === normalized)
    return text.trim()
}

export class BrowserPageDialogs {
  readonly #connection: BrowserDebugger
  readonly #isWorking: () => boolean
  readonly #protected: () => boolean
  readonly #getUrl: () => string
  readonly #page: DialogPage
  readonly #debugger: DialogPage['debugger']
  readonly #waiters = new Set<(error?: Error) => void>()
  #frameId?: string
  #restore?: () => void
  #held?: HeldDialog
  #events?: NativeEvents

  constructor(connection: BrowserDebugger, isWorking: () => boolean, hasSensitiveInputs: () => boolean, getUrl: () => string, page: DialogPage) {
    this.#connection = connection
    this.#isWorking = isWorking
    this.#protected = hasSensitiveInputs
    this.#getUrl = getUrl
    this.#page = page
    this.#debugger = page.debugger
    if (!process.versions.electron?.startsWith('44.') || !(page instanceof EventEmitter))
      return
    this.#events = page
    this.#debugger.on('message', this.#onMessage)
    this.#debugger.on('detach', this.#onDetach)
    this.#events.on('-cancel-dialogs', this.#forget)
  }

  get pending(): BrowserDialog | undefined {
    const held = this.#held
    if (!held)
      return
    if (Date.now() >= held.dialog.expiresAt || !this.#current(held.frame, held.url)) {
      this.clear()
      return
    }
    if (this.#protected())
      delete held.dialog.message
    return { ...held.dialog }
  }

  validate(action: DialogAction): void {
    const dialog = this.pending
    if (!dialog || dialog.dialogId !== action.dialogId)
      throw new BrowserHostError('BROWSER_TARGET_STALE', 'Dialog has closed or changed')
    if (action.accept && !dialog.message)
      throw new BrowserHostError('BROWSER_HUMAN_INPUT_REQUIRED', 'Cannot accept a dialog without a safe message')
  }

  async respond(action: DialogAction, assertControl: () => void, onDispatch: () => void): Promise<void> {
    assertControl()
    this.validate(action)
    onDispatch()
    assertControl()
    this.validate(action)
    const held = this.#held!
    this.#forget()
    try {
      held.reply(action.accept, '')
    }
    catch {
      throw new BrowserHostError('BROWSER_TARGET_STALE', 'Dialog is no longer available')
    }
  }

  async race<T>(task: Promise<T>): Promise<T | undefined> {
    if (!this.#events)
      return task
    const opened = Promise.withResolvers<undefined>()
    const interrupt = (error?: Error) => error ? opened.reject(error) : opened.resolve(undefined)
    if (this.pending)
      interrupt()
    else
      this.#waiters.add(interrupt)
    try {
      return await Promise.race([opened.promise, task])
    }
    finally {
      this.#waiters.delete(interrupt)
    }
  }

  clear(): void {
    const held = this.#held
    this.#forget()
    if (held && !this.#page.isDestroyed()) {
      try {
        held.reply(false, '')
      }
      catch {}
    }
  }

  dispose(): void {
    if (!this.#events)
      return
    this.#debugger.off('message', this.#onMessage)
    this.#debugger.off('detach', this.#onDetach)
    this.#events.off('-cancel-dialogs', this.#forget)
    this.#events = undefined
    this.#onDetach()
  }

  readonly #forget = () => {
    this.#restore?.()
    clearTimeout(this.#held?.timer)
    this.#held = undefined
  }

  readonly #onDetach = () => {
    this.#frameId = undefined
    this.clear()
    for (const interrupt of this.#waiters)
      interrupt(new BrowserHostError('BROWSER_PAGE_FAILED', 'Browser debugger was released'))
  }

  #current(frame: WebFrameMain, url: string): boolean {
    const source = URL.parse(url)
    return !!this.#events && !this.#connection.disposed && this.#isWorking() && !this.#page.isDestroyed()
      && this.#debugger.isAttached() && this.#page.mainFrame === frame && !frame.detached
      && !!source && /^https?:$/.test(source.protocol) && !source.username && !source.password
      && source.origin === frame.origin && url === frame.url && url === this.#page.getURL() && url === this.#getUrl()
  }

  readonly #onMessage = (_event: unknown, method: string, params: unknown, sessionId?: string) => {
    if (sessionId)
      return
    if (method === 'Page.frameNavigated') {
      const result = cdpFrameTreeNodeSchema.safeParse(params)
      if (result.success && !result.data.frame.parentId) {
        this.clear()
        this.#frameId = result.data.frame.id
      }
    }
    else if (method === 'Page.javascriptDialogClosed') {
      this.#forget()
    }
    else if (method === 'Page.javascriptDialogOpening' && this.#isWorking()) {
      if (this.#held || this.#restore) {
        this.clear()
        return
      }
      const opening = openingSchema.safeParse(params)
      if (opening.success && opening.data.frameId === this.#frameId)
        this.#intercept(opening.data)
    }
  }

  #intercept(opening: z.infer<typeof openingSchema>) {
    const page = this.#page
    const events = this.#events
    const frame = !page.isDestroyed() && page.mainFrame
    if (!events || !frame || !this.#current(frame, opening.url))
      return
    // Electron 44 的 CDP 应答不会关闭系统模态框，只拦截紧随事件的单次原生回调。
    const listeners = events.rawListeners(NATIVE_DIALOG)
    if (listeners.length !== 1 || listeners[0].length !== 2)
      return
    const original = listeners[0] as NativeHandler
    let timer: ReturnType<typeof setTimeout>
    let intercept: NativeHandler
    const restore = () => {
      if (this.#restore !== restore)
        return
      this.#restore = undefined
      clearTimeout(timer)
      events.off(NATIVE_DIALOG, intercept)
      events.on(NATIVE_DIALOG, original)
    }
    intercept = (details, reply) => {
      const current = this.#restore === restore && events.rawListeners(NATIVE_DIALOG).length === 1
      restore()
      if (!current || details?.frame !== frame || details.dialogType !== opening.type || details.messageText !== opening.message
        || typeof reply !== 'function' || !this.#current(frame, opening.url)) {
        return original.call(page, details, reply)
      }
      const message = this.#protected() ? undefined : safeMessage(opening.message)
      const dialog = { dialogId: randomUUID(), type: opening.type, expiresAt: Date.now() + DIALOG_TTL_MS, ...(message && { message }) }
      const timeout = setTimeout(() => this.clear(), DIALOG_TTL_MS)
      timeout.unref()
      this.#held = { dialog, frame, url: opening.url, reply, timer: timeout }
      for (const interrupt of this.#waiters)
        interrupt()
    }
    timer = setTimeout(restore, 100)
    timer.unref()
    this.#restore = restore
    events.off(NATIVE_DIALOG, original)
    events.on(NATIVE_DIALOG, intercept)
  }
}
