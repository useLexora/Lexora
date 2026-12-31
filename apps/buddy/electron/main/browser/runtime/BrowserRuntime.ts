import type {
  BrowserAcquireControlParams,
  BrowserActParams,
  BrowserDescriptor,
  BrowserObserveParams,
  BrowserOpenParams,
  BrowserPageOwner,
  BrowserReadParams,
  BrowserReleaseControlParams,
  BrowserScreenshotReadParams,
  BrowserSelector,
  BrowserSessionParams,
  BrowserSource,
  BrowserValidateActionParams,
  BrowserWorkspaceParams,
} from '../../../../shared/browser'
import type { NetworkAuthorizer } from '../../../../shared/network/networkAuthorization'
import type { BrowserHost } from '../BrowserHost'
import type { BrowserOperationGuard } from '../BrowserOperationGuard'
import type { BrowserRequest } from './BrowserExecution'
import type { BrowserBackendFactories } from './BrowserTargetRouter'
import type { BrowserTaskBindings } from './BrowserTaskBindings'
import { isDeepStrictEqual } from 'node:util'
import { BROWSER_ACTION_KINDS } from '../../../../shared/browser'
import { BrowserHostError } from '../BrowserHostError'
import { projectBrowserState } from '../browserRuntimeProjection'
import { BrowserExecution, stale, unsupported } from './BrowserExecution'
import { BrowserPageReferences } from './BrowserPageReferences'
import { newBrowserTabId } from './BrowserPageResource'
import { BrowserTargetRouter } from './BrowserTargetRouter'
import { electronBrowserPage } from './ElectronBrowserBackend'

export interface BrowserRuntimeOptions {
  backends?: BrowserBackendFactories
  maxSessions?: number
}

function assertBuiltin(selector?: BrowserSelector) {
  if (selector && (selector.source !== 'builtin' || (selector.instanceId && selector.instanceId !== 'builtin') || (selector.generation !== undefined && selector.generation !== 0)))
    stale()
}

export class BrowserRuntime {
  readonly #host: BrowserHost
  readonly #execution = new BrowserExecution()
  readonly #external: BrowserTargetRouter
  readonly #turns: BrowserTaskBindings
  readonly #operations: BrowserOperationGuard
  readonly #references = new BrowserPageReferences()
  readonly #selections = new Map<BrowserSource, AbortController>()
  #drain: Promise<unknown> = Promise.resolve()

  constructor(host: BrowserHost, turns: BrowserTaskBindings, operations: BrowserOperationGuard, options: BrowserRuntimeOptions) {
    this.#host = host
    this.#turns = turns
    this.#operations = operations
    this.#external = new BrowserTargetRouter(options.backends ?? {}, turns, this.#execution, () => host.hasSessionCapacity, options.maxSessions)
  }

  get externalUsage(): { count: number, retiring: boolean } {
    return this.#external.usage
  }

  /** The private local adapter is bound to an existing built-in guest and grants no network authorizer. */
  readonly adapter = {
    getState: (sessionId: string) => this.#host.getRuntimeState(sessionId),
    getStateForConversation: (conversationId: string) => this.#host.getStateForConversation(conversationId),
    observe: (input: BrowserObserveParams) => this.#execution.observe(electronBrowserPage(this.#host, input), input),
    validateAction: (input: BrowserValidateActionParams) => this.#execution.validate(electronBrowserPage(this.#host, input), input),
    acquireControl: (input: BrowserAcquireControlParams) => this.#execution.acquire(input, electronBrowserPage(this.#host, input)),
    act: (input: BrowserActParams) => this.#execution.act(electronBrowserPage(this.#host, input), input),
    releaseControl: (input: BrowserReleaseControlParams) => this.#execution.release(input),
  }

  isReferenceCurrent(referenceId: string, conversationId: string) {
    return this.#references.isCurrent(referenceId, conversationId)
  }

  discardReferences(conversationId: string, referenceIds: readonly string[]) {
    this.#references.discard(conversationId, referenceIds)
  }

  #selectionSignal(source: BrowserSource, parent?: AbortSignal) {
    let selection = this.#selections.get(source)
    if (!selection) {
      selection = new AbortController()
      this.#selections.set(source, selection)
    }
    return parent ? AbortSignal.any([parent, selection.signal]) : selection.signal
  }

  #stopSelections(source?: BrowserSource) {
    for (const [key, controller] of this.#selections) {
      if (!source || source === key) {
        this.#selections.delete(key)
        controller.abort()
      }
    }
  }

  async discoverForUser(source: BrowserSource, conversationId: string) {
    this.#operations.assertCanMutate()
    if (source !== 'builtin') {
      const signal = this.#selectionSignal(source)
      const pages = await this.#external.selectForUser(source, signal)
      signal.throwIfAborted()
      return pages.map(page => this.#references.issue(conversationId, page))
    }
    const browser: BrowserDescriptor = {
      source,
      instanceId: 'builtin',
      generation: 0,
      capabilities: ['observe', 'read', 'screenshot', 'release', ...BROWSER_ACTION_KINDS],
    }
    return this.#host.listUserTabs(conversationId).map(tab => this.#references.issue(conversationId, {
      browser,
      summary: { ...tab, tabId: newBrowserTabId() },
      originalTabId: tab.tabId,
      current: () => this.#host.listUserTabs(conversationId).some(current => current.tabId === tab.tabId && isDeepStrictEqual(current.target, tab.target)),
    }))
  }

  async workspace(input: BrowserWorkspaceParams, authorize?: NetworkAuthorizer, signal?: AbortSignal) {
    const { action, owner, conversationId } = input
    signal?.throwIfAborted()
    if (action === 'finish') {
      const turn = this.#turns.get(conversationId, owner)
      this.#host.workspace(input)
      if (turn) {
        this.#references.clear(undefined, turn)
        await this.#external.finish(turn)
      }
      return []
    }
    if ((action === 'discover' || action === 'claim') && input.referenceId) {
      this.#operations.assertCanMutate()
      const turn = this.#turns.interactive(conversationId, owner)
      const reference = this.#references.resolve(input, turn)
      if (action === 'discover')
        return [reference.summary]
      if (reference.native)
        return this.#external.claim(input, authorize, signal, reference)
      return this.#host.workspace(input, undefined, reference.originalTabId)
    }
    if (action === 'discover') {
      this.#operations.assertCanMutate()
      this.#turns.interactive(conversationId, owner)
      if (input.browser && input.browser.source !== 'builtin')
        return this.#external.discover(input, this.#selectionSignal(input.browser.source, signal))
      assertBuiltin(input.browser)
    }
    if (action === 'claim' && input.target.browser) {
      this.#operations.assertCanMutate()
      return this.#external.claim(input, authorize, signal)
    }
    if (action === 'show' || action === 'release') {
      this.#operations.assertCanMutate()
      const page = this.#external.find(conversationId, { ...owner, tabId: input.tabId })
      if (page) {
        if (action === 'show') {
          await page.show()
        }
        else {
          if (!page.canRelease)
            unsupported()
          await this.#external.release(page)
        }
        return []
      }
    }
    const tabs = this.#host.workspace(input, authorize)
    if (action === 'begin' || action === 'list')
      tabs.push(...this.#external.list(conversationId, owner))
    return tabs
  }

  #resolve(input: BrowserAcquireControlParams) {
    const page = this.#external.get(input.sessionId)
    return page ? page.execution(input.owner, input.pageId) : electronBrowserPage(this.#host, input)
  }

  async open(input: BrowserOpenParams, request: BrowserRequest) {
    request.signal?.throwIfAborted()
    this.#operations.assertCanMutate()
    if (input.browser?.source === 'builtin')
      assertBuiltin(input.browser)
    const external = input.browser && input.browser.source !== 'builtin'
      ? await this.#external.create(input, request.signal)
      : undefined
    const { sessionId, pageId } = external?.state ?? this.#host.ensureAgentSession(input.conversationId, input.owner)
    const identity = { sessionId, pageId, owner: input.owner }
    try {
      const page = this.#resolve(identity)
      const until = await this.#execution.request(sessionId, request, scope => page.withNetwork(scope, async () => {
        const lease = await this.#execution.acquire(identity, page, scope.signal)
        try {
          return await this.#execution.controlled(lease, scope, async (backend, context) => {
            if (input.target.kind === 'url') {
              if (!backend.navigate || !backend.capabilities.network)
                unsupported()
              if (external)
                await context.authorize(input.target.url)
              context.assertCurrent()
              return backend.navigate(input.target.url, context, input.until)
            }
            if (external)
              unsupported()
            await this.#host.openLocalFile(sessionId, { entryPath: input.target.entryPath, rootPath: input.target.rootPath }, 'document-ready', context.assertCurrent)
            context.assertCurrent()
            return input.until && this.#host.waitFor(sessionId, input.until)
          })
        }
        finally {
          await this.#execution.releaseAfterOpen(lease)
        }
      }))
      const state = external ? external.snapshot() : projectBrowserState(this.#host.getState(sessionId))
      return { state, ...(until && { until }) }
    }
    catch (error) {
      if (external)
        await this.#external.release(external, external.temporary)
      throw error
    }
  }

  getState({ sessionId, owner }: BrowserSessionParams) {
    const page = this.#external.get(sessionId)
    if (!page)
      return projectBrowserState(this.#host.getRuntimeState(sessionId, owner))
    page.assertOwner(owner)
    return page.snapshot()
  }

  findSession(conversationId: string, owner: BrowserPageOwner) {
    const page = this.#external.find(conversationId, owner)
    if (page)
      return page.snapshot()
    const state = this.#host.findAgentSession(conversationId, owner)
    if (!state)
      throw new BrowserHostError(owner.tabId ? 'BROWSER_TAB_GONE' : 'BROWSER_SESSION_NOT_FOUND', 'Browser session is unavailable')
    this.#host.assertOwner(state.sessionId, owner)
    return projectBrowserState(state)
  }

  acquireControl(input: BrowserAcquireControlParams, signal?: AbortSignal) {
    this.#operations.assertCanMutate()
    return this.#execution.acquire(input, this.#resolve(input), signal)
  }

  releaseControl(input: BrowserReleaseControlParams) {
    return this.#execution.release(input)
  }

  observe(input: BrowserObserveParams, request: BrowserRequest) {
    const target = this.#resolve(input)
    return this.#execution.request(input.sessionId, request, scope => this.#execution.observe(target, input, scope))
  }

  read(input: BrowserReadParams, request: BrowserRequest) {
    const target = this.#resolve(input)
    return this.#execution.request(input.sessionId, request, scope => this.#execution.read(target, input, scope))
  }

  readScreenshot(input: BrowserScreenshotReadParams) {
    const page = this.#resolve(input)
    const context = page.context()
    context.assertCurrent()
    if (!page.backend.capabilities.screenshot || !page.backend.readScreenshot)
      unsupported()
    return page.backend.readScreenshot(input, context)
  }

  validateAction(input: BrowserValidateActionParams) {
    return this.#execution.validate(this.#resolve(input), input)
  }

  act(input: BrowserActParams, request: BrowserRequest) {
    this.#operations.assertCanMutate()
    const target = this.#resolve(input)
    return this.#execution.request(input.sessionId, request, scope => this.#execution.act(target, input, scope))
  }

  async cancelExecution(conversationId: string, owner: BrowserPageOwner) {
    if (!await this.#external.cancel(conversationId, owner))
      await this.#host.cancelExecution(conversationId, owner)
  }

  async close({ sessionId, owner }: BrowserSessionParams) {
    const page = this.#external.get(sessionId)
    if (page) {
      page.assertOwner(owner)
      return this.#external.release(page, true)
    }
    this.#host.assertOwner(sessionId, owner)
    if (!this.#host.getGuestDescriptor(sessionId).owner)
      throw new BrowserHostError('BROWSER_CONTROL_REQUIRED', 'The user owns this tab')
    return this.#host.close(sessionId)
  }

  revokeControl(sessionId: string) {
    void this.#execution.revoke(sessionId).catch(() => {})
  }

  async revokeSource(source: BrowserSource) {
    this.#turns.revokeSource(source)
    this.#stopSelections(source)
    this.#references.clear(source)
    if (source === 'builtin')
      this.#host.releaseUserTabs()
    else
      await this.#external.revoke(source)
  }

  disconnect() {
    this.#stopSelections()
    this.#references.clear()
    this.#drain = Promise.allSettled([this.#drain, this.#external.disconnect(), this.#execution.disconnect()]).then(() => {})
  }

  async dispose() {
    this.#stopSelections()
    this.#references.clear()
    await Promise.allSettled([this.#drain, this.#external.dispose(), this.#execution.disconnect()])
  }
}
