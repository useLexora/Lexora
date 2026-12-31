import type { BrowserValidateActionParams } from '../../../../shared/browser'
import type { BrowserBackendCapabilities, BrowserBackendContext, BrowserBackendInstance, BrowserBackendLease, BrowserBackendPage, BrowserBackendTarget } from '../runtime/BrowserBackend'
import type { FirefoxConnection } from './firefoxConnection'
import type { FirefoxDocument } from './firefoxDocument'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { BROWSER_DEFAULT_OBSERVATION_ELEMENT_LIMIT } from '../../../../shared/browser'
import { BrowserHostError } from '../BrowserHostError'
import { stale, unsupported } from '../runtime/BrowserExecution'
import { firefoxError } from './firefoxConnection'
import { createReader, observation, readContent, selectorFor } from './firefoxContent'
import { inspect } from './firefoxDocument'

// Firefox's intercepts are session-scoped and cannot guarantee fail-closed network mediation.
const capabilities: BrowserBackendCapabilities = { actions: ['wait'], read: ['text', 'links', 'tables'], network: false }

export async function watchFirefoxPage(connection: FirefoxConnection, instance: BrowserBackendInstance, doc: FirefoxDocument, signal: AbortSignal) {
  const scope = randomUUID()
  const lifetime = new AbortController()
  const reader = createReader()
  let owner: BrowserBackendContext | undefined
  let lease: BrowserBackendLease | undefined
  let last: { id: string, expires: number } | undefined
  let expiry: ReturnType<typeof setTimeout> | undefined
  const target: BrowserBackendTarget = {
    ...instance,
    capabilities,
    visible: true,
    tabId: doc.context,
    documentId: scope,
    url: doc.url,
    title: doc.title,
  }

  const disconnected = () => revoke('disconnected')
  const unlisten = connection.listen(handleEvent)
  connection.signal.addEventListener('abort', disconnected, { once: true })

  function invalidate() {
    last = undefined
    reader.clear()
  }

  function detach() {
    if (lifetime.signal.aborted)
      return
    unlisten()
    connection.signal.removeEventListener('abort', disconnected)
    owner?.signal.removeEventListener('abort', detach)
    clearTimeout(expiry)
    lifetime.abort(firefoxError('BROWSER_TARGET_STALE'))
    invalidate()
    lease = undefined
    if (!connection.signal.aborted)
      void inspect(connection, connection.signal, doc, 'stop', scope).catch(() => {})
  }

  function revoke(reason: Parameters<BrowserBackendContext['revoke']>[0]) {
    if (lifetime.signal.aborted)
      return
    detach()
    owner?.revoke(reason)
  }

  function handleEvent(method: string, params: Record<string, unknown>) {
    if (method === 'script.message' && params.channel === scope)
      revoke('user_controlled')
    if (method === 'script.realmDestroyed' && params.realm === doc.realm)
      revoke('revoked')
    if (method === 'browsingContext.contextCreated' && params.parent === doc.context)
      revoke('revoked')
    if (params.context !== doc.context)
      return
    if (method === 'browsingContext.contextDestroyed')
      revoke('closed')
    else if (method === 'browsingContext.userPromptOpened')
      revoke('user_controlled')
    else if (method === 'browsingContext.navigationStarted' || method === 'browsingContext.fragmentNavigated' || method === 'browsingContext.historyUpdated')
      revoke('revoked')
  }

  function current(context: BrowserBackendContext, input: Pick<BrowserBackendContext, 'sessionId' | 'pageId'> = context) {
    context.assertCurrent()
    context.signal.throwIfAborted()
    if (lifetime.signal.aborted || !owner || owner.signal.aborted || owner.pageId !== context.pageId || owner.sessionId !== context.sessionId
      || input.sessionId !== context.sessionId || input.pageId !== context.pageId) {
      stale()
    }
  }

  async function capture(context: BrowserBackendContext, operation: 'check' | 'observe' | 'read', options?: object) {
    current(context)
    try {
      const meta = await inspect(connection, AbortSignal.any([lifetime.signal, context.signal]), doc, operation, scope, options)
      current(context)
      doc.title = meta.title
      return meta
    }
    catch (error) {
      if (error instanceof BrowserHostError && (error.code === 'BROWSER_TARGET_STALE' || error.code === 'BROWSER_CAPABILITY_UNAVAILABLE'))
        revoke('revoked')
      throw error
    }
  }

  function validate(input: BrowserValidateActionParams, context: BrowserBackendContext) {
    current(context, input)
    if (!last || last.id !== input.observationId || Date.now() >= last.expires || input.documentRevision !== 0)
      stale()
    const { action } = input
    if (action.kind !== 'wait' || (action.condition !== 'page-ready' && action.condition !== 'text-visible'))
      unsupported()
    return action
  }

  const page: BrowserBackendPage = {
    capabilities,
    state() {
      if (lifetime.signal.aborted || !owner || owner.signal.aborted)
        stale()
      return { ...target, title: doc.title }
    },
    async acquire(context) {
      current(context)
      if (lease)
        throw firefoxError('BROWSER_IN_USE')
      const acquired: BrowserBackendLease = {
        assertCurrent() {
          current(context)
          if (lease !== acquired)
            stale()
        },
        release() {
          if (lease === acquired)
            lease = undefined
        },
      }
      lease = acquired
      try {
        await capture(context, 'check')
        acquired.assertCurrent()
        return acquired
      }
      catch (error) {
        acquired.release()
        throw error
      }
    },
    async observe(input, context) {
      current(context, input)
      if (input.mode === 'screenshot' || input.fullPage)
        unsupported()
      const maxElements = input.maxElements ?? BROWSER_DEFAULT_OBSERVATION_ELEMENT_LIMIT
      const { data, ready } = await capture(context, 'observe', { maxElements, selector: selectorFor(input), query: input.query ?? '' })
      current(context)
      const result = observation({ ...input, maxElements }, doc, data, ready)
      last = { id: result.observationId, expires: Date.now() + 120_000 }
      return result
    },
    async read(input, context) {
      current(context, input)
      if (input.target || input.filter || !capabilities.read?.includes(input.mode ?? 'text'))
        unsupported()
      if (input.cursor) {
        await capture(context, 'check')
        current(context)
        return reader.read(input)
      }
      const { data } = await capture(context, 'read', { mode: input.mode ?? 'text', selector: selectorFor(input) })
      current(context)
      return reader.read(input, readContent(input, doc, data))
    },
    validateAction(input, context) {
      validate(input, context)
    },
    async act(input, context) {
      const action = validate(input, context)
      if (!lease)
        throw firefoxError('BROWSER_CONTROL_REQUIRED')
      const held = lease
      held.assertCurrent()
      const until = Date.now() + action.timeoutMs
      for (;;) {
        held.assertCurrent()
        const meta = action.condition === 'page-ready'
          ? await capture(context, 'check')
          : await capture(context, 'read', { selector: 'body', mode: 'text' })
        held.assertCurrent()
        current(context)
        const matched = action.condition === 'page-ready'
          ? meta.ready
          : readContent(input, doc, meta.data).items.some(item => item.kind === 'text' && item.text.includes(action.text))
        if (matched)
          return { receipt: { effect: 'confirmed', evidence: ['wait-satisfied'] } }
        const remaining = until - Date.now()
        if (remaining <= 0) {
          throw Object.assign(new BrowserHostError('BROWSER_PAGE_FAILED', 'Browser wait timed out', 'WAIT_TIMEOUT'), {
            receipt: { effect: 'no-effect', evidence: ['wait-timeout'] },
          })
        }
        await delay(Math.min(remaining, 150), undefined, { signal: AbortSignal.any([context.signal, lifetime.signal]) })
      }
    },
    async show(context) {
      await capture(context, 'check')
      current(context)
      context.onDispatch()
      await connection.command('browsingContext.activate', { context: doc.context }, AbortSignal.any([context.signal, lifetime.signal]))
      await capture(context, 'check')
    },
    invalidate,
    detach,
  }

  try {
    await inspect(connection, AbortSignal.any([signal, lifetime.signal]), doc, 'watch', scope)
    signal.throwIfAborted()
    lifetime.signal.throwIfAborted()
    expiry = setTimeout(detach, 120_000)
    expiry.unref()
  }
  catch (error) {
    detach()
    throw error
  }
  return {
    target,
    detach,
    signal: lifetime.signal,
    get attached() { return !!owner && !lifetime.signal.aborted },
    async verify(pending: AbortSignal) {
      await inspect(connection, pending, doc, 'check', scope)
      lifetime.signal.throwIfAborted()
    },
    async attach(context: BrowserBackendContext) {
      if (owner || lifetime.signal.aborted)
        stale()
      clearTimeout(expiry)
      owner = context
      context.signal.addEventListener('abort', detach, { once: true })
      try {
        await capture(context, 'check')
        current(context)
        return page
      }
      catch (error) {
        detach()
        throw error
      }
    },
  }
}
