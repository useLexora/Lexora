import type { BrowserAcquireControlParams, BrowserAction, BrowserActParams, BrowserControlLease, BrowserObserveParams, BrowserReadParams, BrowserReleaseControlParams, BrowserStateSnapshot, BrowserValidateActionParams } from '../../../../shared/browser'
import type { BrowserInteractionHandler } from '../../../../shared/browser/browserInteraction'
import type { NetworkAuthorizer } from '../../../../shared/network/networkAuthorization'
import type { BrowserBackendContext, BrowserBackendLease, BrowserBackendPage } from './BrowserBackend'
import { sameBrowserExecution } from '../../../../shared/browser/session'
import { BrowserHostError } from '../BrowserHostError'

export interface BrowserRequest {
  authorize: NetworkAuthorizer
  signal?: AbortSignal
  interact?: BrowserInteractionHandler
}

export interface BrowserExecutionPage {
  backend: BrowserBackendPage
  context: (request?: BrowserRequest) => BrowserBackendContext
  withNetwork: <T>(request: BrowserRequest, run: () => Promise<T>) => Promise<T>
  state: () => BrowserStateSnapshot
  controlEpoch: () => number
  onReleaseFailure: () => void
}

export function unsupported(): never {
  throw new BrowserHostError('BROWSER_CAPABILITY_UNAVAILABLE', 'The selected browser cannot safely perform this operation')
}

export function stale(): never {
  throw new BrowserHostError('BROWSER_TARGET_STALE', 'The selected browser target has changed')
}

export function assertAction(page: BrowserBackendPage, action: BrowserAction) {
  if (!page.validateAction || !page.act || !page.capabilities.actions.includes(action.kind))
    unsupported()
  if (action.kind === 'batch' && action.actions.some(step => !page.capabilities.actions.includes(step.kind)))
    unsupported()
}

interface ControlledPage {
  readonly lifetime: AbortController
  readonly lease: BrowserControlLease
  readonly actual: BrowserBackendLease
  readonly target: BrowserExecutionPage
  used: boolean
}

/** A Core lease is usable only while the exact backend lease is alive. Never reacquire on failure. */
export class BrowserExecution {
  readonly #controls = new Map<string, ControlledPage>()
  readonly #pending = new Map<string, AbortController>()
  readonly #requests = new Map<string, AbortController>()

  async request<T>(sessionId: string, request: BrowserRequest, run: (scope: BrowserRequest) => Promise<T>) {
    if (this.#requests.has(sessionId))
      throw new BrowserHostError('BROWSER_IN_USE', 'A browser request is still active')
    const lifetime = new AbortController()
    const signal = request.signal ? AbortSignal.any([lifetime.signal, request.signal]) : lifetime.signal
    signal.throwIfAborted()
    this.#requests.set(sessionId, lifetime)
    try {
      const result = await run({ ...request, signal })
      signal.throwIfAborted()
      return result
    }
    finally {
      this.#requests.delete(sessionId)
      lifetime.abort()
    }
  }

  async acquire(input: BrowserAcquireControlParams, target: BrowserExecutionPage, signal?: AbortSignal) {
    const { sessionId, pageId, owner } = input
    signal?.throwIfAborted()
    if (this.#controls.has(sessionId) || this.#pending.has(sessionId))
      throw new BrowserHostError('BROWSER_IN_USE', 'Another browser operation owns this page')
    const lifetime = new AbortController()
    this.#pending.set(sessionId, lifetime)
    const abort = () => lifetime.abort()
    signal?.addEventListener('abort', abort, { once: true })
    let actual: BrowserBackendLease | undefined
    try {
      const context = target.context()
      const current = () => {
        lifetime.signal.throwIfAborted()
        context.assertCurrent()
      }
      current()
      actual = await target.backend.acquire({ ...context, assertCurrent: current, signal: AbortSignal.any([context.signal, lifetime.signal]) })
      current()
      actual.assertCurrent()
      const lease: BrowserControlLease = { sessionId, pageId, ...(owner && { owner }), controller: 'agent', controlEpoch: target.controlEpoch() }
      this.#controls.set(sessionId, { actual, lease, target, lifetime, used: false })
      return lease
    }
    catch (error) {
      lifetime.abort()
      if (actual) {
        try {
          await actual.release()
        }
        catch {
          target.onReleaseFailure()
        }
      }
      throw error
    }
    finally {
      signal?.removeEventListener('abort', abort)
      this.#pending.delete(sessionId)
    }
  }

  #control(input: BrowserReleaseControlParams) {
    const held = this.#controls.get(input.sessionId)
    if (!held || held.lease.pageId !== input.pageId || held.lease.controlEpoch !== input.controlEpoch
      || !sameBrowserExecution(held.lease.owner, input.owner) || held.lease.owner?.tabId !== input.owner?.tabId) {
      throw new BrowserHostError('BROWSER_CONTROL_REQUIRED', 'Browser operation lease has expired')
    }
    return held
  }

  async release(input: BrowserReleaseControlParams) {
    const held = this.#control(input)
    held.lifetime.abort()
    this.#controls.delete(input.sessionId)
    this.#pending.set(input.sessionId, held.lifetime)
    try {
      await held.actual.release()
    }
    catch (error) {
      held.target.onReleaseFailure()
      throw error
    }
    finally {
      this.#pending.delete(input.sessionId)
    }
  }

  async releaseAfterOpen(input: BrowserReleaseControlParams) {
    try {
      await this.release(input)
    }
    catch (error) {
      if (!(error instanceof BrowserHostError) || !['BROWSER_CONTROL_REQUIRED', 'BROWSER_USER_CONTROLLED', 'BROWSER_TARGET_STALE', 'BROWSER_SESSION_NOT_FOUND'].includes(error.code))
        throw error
    }
  }

  revoke(sessionId: string) {
    this.#requests.get(sessionId)?.abort()
    this.#pending.get(sessionId)?.abort()
    const held = this.#controls.get(sessionId)
    return held ? this.release(held.lease) : Promise.resolve()
  }

  disconnect() {
    for (const current of this.#requests.values())
      current.abort()
    for (const pending of this.#pending.values())
      pending.abort()
    return Promise.allSettled([...this.#controls.keys()].map(id => this.revoke(id)))
  }

  async controlled<T>(input: BrowserReleaseControlParams, request: BrowserRequest | undefined, execute: (page: BrowserBackendPage, context: BrowserBackendContext) => Promise<T>) {
    const held = this.#control(input)
    if (held.used)
      stale()
    held.used = true
    const base = held.target.context(request)
    const signal = AbortSignal.any([base.signal, held.lifetime.signal])
    const assertCurrent = () => {
      signal.throwIfAborted()
      this.#control(input)
      base.assertCurrent()
      held.actual.assertCurrent()
    }
    const context: BrowserBackendContext = {
      ...base,
      signal,
      assertCurrent,
      onDispatch: () => {
        assertCurrent()
        base.onDispatch()
      },
    }
    assertCurrent()
    const result = await execute(held.target.backend, context)
    assertCurrent()
    return result
  }

  async observe(target: BrowserExecutionPage, input: BrowserObserveParams, request?: BrowserRequest) {
    const { capabilities } = target.backend
    if ((input.mode === 'screenshot' && !capabilities.screenshot) || (input.fullPage && !capabilities.fullPage))
      unsupported()
    const context = target.context(request)
    context.assertCurrent()
    const observe = () => target.backend.observe(input, context)
    const result = await (request ? target.withNetwork(request, observe) : observe())
    context.assertCurrent()
    if (result.sessionId !== input.sessionId || result.pageId !== input.pageId)
      stale()
    return result
  }

  async read(target: BrowserExecutionPage, input: BrowserReadParams, request: BrowserRequest) {
    const { read, capabilities } = target.backend
    if (!read || !capabilities.read?.length || (!input.cursor && !capabilities.read.includes(input.mode ?? 'text')))
      unsupported()
    const context = target.context(request)
    context.assertCurrent()
    const result = await target.withNetwork(request, () => read(input, context))
    context.assertCurrent()
    return result
  }

  async validate(target: BrowserExecutionPage, input: BrowserValidateActionParams) {
    const context = target.context()
    context.assertCurrent()
    assertAction(target.backend, input.action)
    await target.backend.validateAction!(input, context)
    context.assertCurrent()
  }

  async act(target: BrowserExecutionPage, input: BrowserActParams, request?: BrowserRequest) {
    let dispatched = false
    try {
      this.#control(input).actual.assertCurrent()
      assertAction(target.backend, input.action)
      const execute = () => this.controlled(input, request, async (page, context) => {
        assertAction(page, input.action)
        await page.validateAction!(input, context)
        context.assertCurrent()
        assertAction(page, input.action)
        const result = await page.act!(input, { ...context, onDispatch: () => {
          context.onDispatch()
          dispatched = true
        } })
        context.assertCurrent()
        const observation = result.observation ?? await page.observe({ sessionId: input.sessionId, pageId: input.pageId, owner: input.owner, compact: true, includeDiff: true }, context)
        if (observation.sessionId !== input.sessionId || observation.pageId !== input.pageId)
          stale()
        return { ...result, actionKind: input.action.kind, observation, state: target.state() }
      })
      return await (request ? target.withNetwork(request, execute) : execute())
    }
    catch (error) {
      if (error instanceof Error && 'receipt' in error)
        throw error
      throw Object.assign(error instanceof Error ? error : new BrowserHostError('BROWSER_PAGE_FAILED', 'Browser operation failed'), {
        receipt: { effect: dispatched ? 'unknown' : 'not-dispatched' },
      })
    }
  }
}
