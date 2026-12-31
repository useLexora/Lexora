import type { BrowserDebuggerListener } from '../BrowserDebugger'
import type { BrowserBackendCapabilities, BrowserBackendContext, BrowserBackendInstance, BrowserBackendPage, BrowserBackendTarget } from '../runtime/BrowserBackend'
import type { ChromiumConnection } from './ChromiumConnection'
import type { ChromiumTarget } from './chromiumConsent'
import type { ManagedChromium } from './managed/launchManagedChromium'
import { z } from 'zod'
import { cdpDocumentSchema, cdpQuerySelectorSchema } from '../browserCdpSchemas'
import { BrowserDebugger } from '../BrowserDebugger'
import { BrowserHostError } from '../BrowserHostError'
import { collectFrameIds, MAX_OBSERVED_FRAMES } from '../browserObservationProjection'
import { BrowserPageDiagnostics } from '../BrowserPageDiagnostics'
import { SemanticBrowserDriver } from '../SemanticBrowserDriver'
import { chromiumTargetSchema, denied, webUrl } from './chromiumConsent'
import { managedActions, managedCapabilities } from './chromiumManagedActions'

const frameSchema = z.object({ id: z.string().min(1), loaderId: z.string().min(1), url: z.string(), urlFragment: z.string().optional() })
const frameTree = z.object({ frameTree: z.object({ frame: frameSchema }) })
const pageInfo = z.object({ targetInfo: chromiumTargetSchema })
const titleNode = z.object({ node: z.object({ children: z.array(z.object({ nodeType: z.number(), nodeValue: z.string() })).optional() }) })
const session = z.object({ sessionId: z.string().min(1) })
const readOnly: BrowserBackendCapabilities = { actions: [], read: ['text', 'links', 'tables'], screenshot: true }

type RevokeReason = Parameters<BrowserBackendContext['revoke']>[0]

export function stale() {
  return new BrowserHostError('BROWSER_TARGET_STALE', 'The selected browser, tab or document has changed. Select it again.')
}

function unsupported() {
  return new BrowserHostError('BROWSER_CAPABILITY_UNAVAILABLE', 'Only page text, links, tables and protected viewport screenshots are available on a personal browser tab.')
}

// No page code or user-entered data crosses this binding. Listen in an isolated
// world and replace a previous listener when the same document is shared again.
const INPUT_WORLD = 'lexora-browser-handoff'
const INPUT_BINDING = 'lexoraBrowserInput'
const INPUT_GUARD = `(() => {
  if (typeof globalThis.${INPUT_BINDING} !== 'function') return null
  globalThis.handoff?.abort()
  const { signal } = globalThis.handoff = new AbortController()
  for (const type of ['pointerdown', 'keydown', 'wheel', 'touchstart', 'beforeinput']) {
    addEventListener(type, event => {
      if (event.isTrusted) globalThis.${INPUT_BINDING}?.(type)
    }, { capture: true, passive: true, signal })
  }
  return document.visibilityState === 'visible'
})()`

/** A selection owns exactly one flattened root session. Other tabs never reach the driver. */
export class ChromiumPage implements BrowserBackendPage {
  readonly capabilities: BrowserBackendCapabilities
  readonly #managed?: ManagedChromium
  act?: BrowserBackendPage['act']
  validateAction?: BrowserBackendPage['validateAction']
  navigate?: BrowserBackendPage['navigate']
  close?: BrowserBackendPage['close']
  readonly #socket: ChromiumConnection
  readonly #connection: BrowserDebugger
  readonly #driver: SemanticBrowserDriver
  readonly #listeners = new Set<BrowserDebuggerListener>()
  readonly #children = new Set<string>()
  readonly #guards = new Set<Promise<unknown>>()
  readonly #target: ChromiumTarget
  readonly #instance: BrowserBackendInstance
  #root?: string
  #frameId?: string
  #state?: BrowserBackendTarget
  #owner?: BrowserBackendContext
  #detached = false
  #armed = false
  #titlePending = false

  constructor(socket: ChromiumConnection, target: ChromiumTarget, instance: BrowserBackendInstance, managed?: ManagedChromium) {
    this.#socket = socket
    this.#managed = managed
    this.capabilities = managed ? managedCapabilities : readOnly
    this.#target = target
    this.#instance = instance
    this.#connection = new BrowserDebugger({
      attach: async () => {
        const attached = await socket.command('Target.attachToTarget', { targetId: target.targetId, flatten: true })
        this.#root = session.parse(attached).sessionId
      },
      isAttached: () => !!this.#root && !socket.closed.aborted,
      detach: () => socket.close(),
      sendCommand: (method, params, child) => {
        if (!this.#root || (child !== undefined && !this.#children.has(child)))
          throw stale()
        return socket.command(method, params, child ?? this.#root)
      },
      subscribe: (listener) => {
        this.#listeners.add(listener)
        return () => {
          this.#listeners.delete(listener)
        }
      },
    })
    this.#driver = new SemanticBrowserDriver({ connection: this.#connection })
    socket.onEvent = (method, params, id) => this.#event(method, params, id)
    socket.closed.addEventListener('abort', () => this.#revoke('disconnected'), { once: true })
  }

  async prepare() {
    const { targetId, url } = this.#target
    const info = await this.#checkTarget()
    if (info.attached)
      throw new BrowserHostError('BROWSER_IN_USE', 'The selected page is already being debugged.')
    await this.#connection.ensureAttached()
    await this.#connection.sendCommand('Page.enable')
    const frame = await this.#frame()
    this.#frameId = frame.id
    let visible = false
    if (this.#managed) {
      await this.#socket.command('Browser.setDownloadBehavior', { behavior: 'deny' })
      await this.#connection.sendCommand('Page.setInterceptFileChooserDialog', { enabled: true, cancel: true })
      await this.#connection.sendCommand('Page.setLifecycleEventsEnabled', { enabled: true })
      await this.#socket.command('Target.setDiscoverTargets', { discover: true, filter: [{ type: 'page' }] })
      await this.#managed.enable(this.#root!, frame.id)
      const actions = managedActions(this.#connection, this.#driver, context => this.#assert(context), frame.id, context => this.#refreshTitle(context))
      this.act = actions.act
      this.validateAction = actions.validateAction
      this.navigate = actions.navigate
      this.close = () => this.detach()
    }
    else {
      visible = await this.#watchInput()
      if (!await this.#driver.watchFrames())
        throw new BrowserHostError('BROWSER_CAPABILITY_UNAVAILABLE', 'This tab cannot be monitored for manual input in all frames.')
      this.#armed = true
      await Promise.all(this.#guards)
    }
    this.#state = {
      ...this.#instance,
      tabId: targetId,
      documentId: frame.loaderId,
      url,
      title: info.title.slice(0, 512),
      visible,
      capabilities: this.capabilities,
    }
    return this.state()
  }

  async #watchInput(child?: string) {
    const port = this.#connection.session(child)
    const { frameIds, truncated } = collectFrameIds(await port.sendCommand('Page.getFrameTree'))
    if (!frameIds.length || truncated)
      throw stale()
    const visible = await Promise.all(frameIds.map(async (frameId) => {
      const { executionContextId } = z.object({ executionContextId: z.number() }).parse(
        await port.sendCommand('Page.createIsolatedWorld', { frameId, worldName: INPUT_WORLD }),
      )
      await port.sendCommand('Runtime.addBinding', { name: INPUT_BINDING, executionContextId })
      const { result } = z.object({ result: z.object({ value: z.boolean() }) }).parse(
        await port.sendCommand('Runtime.evaluate', { contextId: executionContextId, expression: INPUT_GUARD, returnByValue: true }),
      )
      return result.value
    }))
    return visible[0]!
  }

  async #checkTarget() {
    const { targetId, browserContextId, url } = this.#target
    const { targetInfo } = pageInfo.parse(await this.#socket.command('Target.getTargetInfo', { targetId }))
    if (targetInfo.type !== 'page' || targetInfo.subtype || targetInfo.targetId !== targetId
      || targetInfo.browserContextId !== browserContextId || targetInfo.url !== url
      || (!this.#managed && targetInfo.title !== this.#target.title)) {
      throw stale()
    }
    return targetInfo
  }

  async #frame() {
    const { frame } = frameTree.parse(await this.#connection.sendCommand('Page.getFrameTree')).frameTree
    if (frame.url + (frame.urlFragment ?? '') !== this.#target.url)
      throw stale()
    return frame
  }

  async verifySelection() {
    const current = this.state()
    await this.#checkTarget()
    const frame = await this.#frame()
    if (frame.loaderId !== current.documentId || frame.id !== this.#frameId || this.#detached)
      throw stale()
  }

  async claim(target: BrowserBackendTarget, context: BrowserBackendContext) {
    const current = this.state()
    if (this.#owner || current.tabId !== target.tabId || current.documentId !== target.documentId
      || current.instanceId !== target.instanceId || current.generation !== target.generation || current.url !== target.url) {
      throw stale()
    }
    this.#owner = context
    context.signal.addEventListener('abort', this.#release, { once: true })
    this.#assert(context)
    await this.verifySelection()
    this.#assert(context)
  }

  #event(method: string, params: Record<string, unknown>, id?: string) {
    if (this.#detached || !this.#root)
      return
    if (this.#managed) {
      this.#managed.onEvent(method, params, id)
      if (!id && (method === 'Target.targetCreated' || method === 'Target.targetInfoChanged')) {
        const target = chromiumTargetSchema.safeParse(params.targetInfo).data
        if (!target || target.targetId !== this.#target.targetId)
          return this.#revoke('revoked')
        // Target metadata has no loader identity and can still hold the URL or
        // the previous document's title. It is only a hint to reread the DOM.
        if (this.#state && target.url === this.#state.url && target.title !== this.#state.title)
          this.#titlePending = true
      }
      if (method === 'Page.windowOpen' || method === 'Page.fileChooserOpened' || method === 'Page.javascriptDialogOpening')
        return this.#revoke('revoked')
    }
    if (method === 'Target.detachedFromTarget' && params.sessionId === this.#root)
      return this.#revoke('closed')
    if (!id || (id !== this.#root && !this.#children.has(id)))
      return
    const child = id === this.#root ? undefined : id
    if (method === 'Target.attachedToTarget') {
      const info = chromiumTargetSchema.safeParse(params.targetInfo)
      if (!info.success || info.data.type !== 'iframe' || typeof params.sessionId !== 'string')
        return this.#revoke('revoked')
      if (this.#children.size >= MAX_OBSERVED_FRAMES - 1)
        return this.#revoke('revoked')
      this.#children.add(params.sessionId)
      if (!this.#managed) {
        // A new process after the grant would leave a gap before its listener runs.
        if (this.#armed)
          return this.#revoke('revoked')
        const watching = this.#watchInput(params.sessionId).catch(() => this.#revoke('revoked'))
        this.#guards.add(watching)
        void watching.then(() => this.#guards.delete(watching))
      }
    }
    if (method === 'Target.detachedFromTarget' && typeof params.sessionId === 'string')
      this.#children.delete(params.sessionId)
    if (!this.#managed && method === 'Runtime.bindingCalled' && params.name === INPUT_BINDING)
      return this.#revoke('user_controlled')
    if (!this.#managed && (method === 'Page.frameAttached' || method === 'Page.frameNavigated'))
      return this.#revoke('revoked')
    if (!child) {
      if (method === 'Inspector.detached' || method === 'Inspector.targetCrashed')
        return this.#revoke('closed')
      if (method === 'Page.frameNavigated' && !(params.frame as { parentId?: string })?.parentId) {
        const frame = frameSchema.safeParse(params.frame).data
        if (!frame || frame.id !== this.#frameId)
          return this.#revoke('revoked')
        this.#navigated(frame.url + (frame.urlFragment ?? ''), frame.loaderId)
      }
      if (method === 'Page.navigatedWithinDocument' && params.frameId === this.#frameId)
        this.#navigated(params.url)
    }
    for (const listener of this.#listeners)
      listener(method, params, child)
  }

  #navigated(url: unknown, loaderId?: string) {
    if (!this.#managed || !this.#state || typeof url !== 'string' || !webUrl(url))
      return this.#revoke('revoked')
    this.#driver.invalidateDocument()
    if (loaderId)
      this.#driver.didCommitNavigation()
    this.#titlePending = true
    this.#state = { ...this.#state, url, documentId: loaderId ?? this.#state.documentId, title: '' }
  }

  async #refreshTitle(context: BrowserBackendContext) {
    const current = this.#assert(context)
    const expected = this.#state
    const assertDocument = () => {
      this.#assert(context)
      if (this.#state !== expected)
        throw stale()
    }
    const { root } = cdpDocumentSchema.parse(await this.#connection.sendCommand('DOM.getDocument', { depth: 0 }))
    assertDocument()
    if (!root.nodeId || (root.frameId && root.frameId !== this.#frameId))
      throw stale()
    const { nodeId } = cdpQuerySelectorSchema.parse(await this.#connection.sendCommand('DOM.querySelector', { nodeId: root.nodeId, selector: 'html > head > title' }))
    assertDocument()
    let title = ''
    if (nodeId) {
      const { node } = titleNode.parse(await this.#connection.sendCommand('DOM.describeNode', { nodeId, depth: 1 }))
      assertDocument()
      const text = (node.children ?? []).filter(child => child.nodeType === 3).map(child => child.nodeValue).join('')
      title = text.replace(/[\t\n\f\r ]+/g, ' ').trim().slice(0, 512)
    }
    this.#state = { ...current, title }
    this.#titlePending = false
  }

  #assert(context: BrowserBackendContext) {
    if (!this.#owner || context.pageId !== this.#owner.pageId || context.sessionId !== this.#owner.sessionId)
      throw denied()
    context.signal.throwIfAborted()
    context.assertCurrent()
    return this.state()
  }

  state() {
    if (!this.#state || this.#detached || this.#socket.closed.aborted)
      throw stale()
    return { ...this.#state }
  }

  acquire(context: BrowserBackendContext) {
    this.#assert(context)
    let released = false
    return {
      assertCurrent: () => {
        if (released)
          throw stale()
        this.#assert(context)
      },
      release: () => { released = true },
    }
  }

  async observe(input: Parameters<BrowserBackendPage['observe']>[0], context: BrowserBackendContext) {
    // Regional and full-page capture can scroll before the privacy check.
    if (input.fullPage || (input.mode === 'screenshot' && input.selector))
      throw unsupported()
    this.#assert(context)
    await this.#driver.waitForObservationReady()
    if (this.#titlePending)
      await this.#refreshTitle(context)
    const { url, title } = this.#assert(context)
    const result = await this.#driver.observe({ ...input, title, url, status: 'ready' })
    this.#assert(context)
    const actions = new Set<string>(this.capabilities.actions)
    return {
      ...result,
      elements: result.elements.map(element => ({
        ...element,
        actions: element.frameId === this.#frameId ? element.actions.filter(action => actions.has(action)) : [],
        ...(element.inputMode ? { inputMode: 'human' as const } : {}),
      })),
    }
  }

  async read(input: Parameters<NonNullable<BrowserBackendPage['read']>>[0], context: BrowserBackendContext) {
    if (!this.capabilities.read?.includes(input.mode ?? 'text'))
      throw unsupported()
    if (this.#titlePending)
      await this.#refreshTitle(context)
    const { url, title } = this.#assert(context)
    const result = await this.#driver.read({ ...input, title, url, status: 'ready' }, new BrowserPageDiagnostics())
    this.#assert(context)
    return result
  }

  readScreenshot(input: Parameters<NonNullable<BrowserBackendPage['readScreenshot']>>[0], context: BrowserBackendContext) {
    this.#assert(context)
    return this.#driver.resolveScreenshot(input)
  }

  invalidate() {
    if (!this.#detached)
      this.#driver.invalidateDocument()
  }

  #revoke(reason: RevokeReason) {
    if (this.#detached)
      return
    const owner = this.#owner
    void this.detach()
    // A normal turn shutdown also closes the pipe. Do not re-enter the router
    // as a second, independent revocation while it is already retiring the page.
    if (owner && !owner.signal.aborted)
      owner.revoke(reason)
  }

  readonly #release = () => { void this.detach() }

  async detach(): Promise<void> {
    if (this.#detached)
      return this.#managed?.dispose()
    this.#detached = true
    this.#owner?.signal.removeEventListener('abort', this.#release)
    this.#owner = undefined
    this.#driver.dispose()
    this.#connection.dispose()
    this.#socket.close()
    this.#listeners.clear()
    this.#children.clear()
    return this.#managed?.dispose()
  }
}
