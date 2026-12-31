import type { DesktopNetwork } from '../../../network/DesktopNetwork'
import type { BrowserDebuggerListener } from '../../BrowserDebugger'
import type { BrowserBackendContext } from '../../runtime/BrowserBackend'
import type { ChromiumConnection } from '../ChromiumConnection'
import { Buffer } from 'node:buffer'
import { z } from 'zod'
import { publicWebUrl, readResponseBytes } from '../../../../../platform/network/publicWebTransport'
import { browserUrlSchema } from '../../../../../shared/browser/primitives'
import { isFileDownload } from '../../../../../shared/network/networkAuthorization'
import { isLoopbackBrowserUrl } from '../../BrowserSecurityPolicy'

const paused = z.object({
  requestId: z.string().min(1),
  networkId: z.string().optional(),
  redirectedRequestId: z.string().optional(),
  frameId: z.string(),
  resourceType: z.enum(['Document', 'Stylesheet', 'Image', 'Font', 'Script', 'XHR', 'Fetch', 'Other']),
  request: z.object({
    url: browserUrlSchema,
    method: z.literal('GET'),
    hasPostData: z.literal(false).optional(),
    postData: z.never().optional(),
    postDataEntries: z.never().optional(),
  }),
})
const REDIRECTS = new Set([301, 302, 303, 307, 308])
const RESPONSE_LIMIT = 4 * 1024 * 1024
const SESSION_LIMIT = 64 * 1024 * 1024
const RESPONSE_HEADERS = new Set([
  'content-type',
  'content-language',
  'content-security-policy',
  'content-security-policy-report-only',
  'permissions-policy',
  'referrer-policy',
  'x-content-type-options',
  'x-frame-options',
  'cross-origin-embedder-policy',
  'cross-origin-opener-policy',
  'cross-origin-resource-policy',
  'access-control-allow-origin',
  'access-control-allow-credentials',
  'access-control-expose-headers',
])

function blocked(): never {
  throw new Error('BROWSER_NAVIGATION_BLOCKED')
}

function checkedUrl(raw: string, loopback?: string) {
  const url = new URL(browserUrlSchema.parse(raw))
  if (url.username || url.password)
    blocked()
  if (!isLoopbackBrowserUrl(url.href))
    return publicWebUrl(url.href)
  if (Number(url.port) < 1024 || (loopback !== undefined && url.origin !== loopback))
    blocked()
  return url
}

// Chromium has NO host network. Fetch is an opt-in bridge for the one root frame,
// not the perimeter: missing events, other targets and unsupported protocols stay offline.
export class ManagedChromiumNetwork {
  readonly #connection: Pick<ChromiumConnection, 'command' | 'closed'>
  readonly #context: BrowserBackendContext
  readonly #get: DesktopNetwork['get']
  readonly #signal: AbortSignal
  readonly #pending = new Map<string, { networkId?: string, cancel: AbortController }>()
  readonly #redirects = new Map<string, number>()
  #session?: string
  #frame?: string
  #scope?: string
  #requests = 0
  #bytes = 0

  constructor(connection: Pick<ChromiumConnection, 'command' | 'closed'>, context: BrowserBackendContext, networkGet: DesktopNetwork['get']) {
    this.#connection = connection
    this.#context = context
    this.#get = networkGet
    this.#signal = AbortSignal.any([context.signal, connection.closed])
  }

  readonly enable = async (sessionId: string, frameId: string) => {
    this.#signal.throwIfAborted()
    if (this.#session || !sessionId || !frameId || !this.#context.authorize || !this.#get)
      blocked()
    this.#session = sessionId
    this.#frame = frameId
    await this.#connection.command('Network.enable', {}, sessionId)
    await this.#connection.command('Network.setBypassServiceWorker', { bypass: true }, sessionId)
    await this.#connection.command('Network.setCacheDisabled', { cacheDisabled: true }, sessionId)
    await this.#connection.command('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }, sessionId)
    this.#signal.throwIfAborted()
  }

  #cancelPending(networkId?: string) {
    for (const [id, request] of this.#pending) {
      if (networkId !== undefined && request.networkId !== networkId)
        continue
      this.#pending.delete(id)
      request.cancel.abort()
    }
  }

  readonly onEvent: BrowserDebuggerListener = (method, params, sessionId) => {
    if (this.#signal.aborted || !sessionId || sessionId !== this.#session)
      return
    if (method === 'Page.frameNavigated') {
      const frame = params.frame as { id?: string, parentId?: string } | undefined
      if (frame && !frame.parentId && frame.id === this.#frame) {
        // Old-page scripts may start requests after navigation starts but before
        // commit. Revoke those leases too, even without a Network request ID.
        this.#cancelPending()
        this.#redirects.clear()
      }
      return
    }
    if (method === 'Network.loadingFailed' && typeof params.requestId === 'string')
      return this.#cancelPending(params.requestId)
    if (method !== 'Fetch.requestPaused' || typeof params.requestId !== 'string')
      return
    const { requestId } = params
    const fail = () => {
      if (!this.#signal.aborted)
        void this.#connection.command('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, sessionId).catch(() => {})
    }
    const event = paused.safeParse(params)
    if (!event.success || event.data.frameId !== this.#frame || ++this.#requests > 512 || this.#pending.has(requestId))
      return fail()
    // Retire old slots synchronously, before applying the same concurrency cap.
    if (event.data.resourceType === 'Document')
      this.#cancelPending()
    if (this.#pending.size >= 8 || this.#bytes >= SESSION_LIMIT)
      return fail()
    const cancel = new AbortController()
    this.#pending.set(requestId, { networkId: event.data.networkId, cancel })
    const active = AbortSignal.any([this.#signal, cancel.signal])
    void this.#serve(event.data, active).catch(fail).finally(() => {
      if (this.#pending.get(requestId)?.cancel === cancel)
        this.#pending.delete(requestId)
    })
  }

  async #serve(event: z.infer<typeof paused>, active: AbortSignal) {
    const { resourceType, requestId, redirectedRequestId, request } = event
    const document = resourceType === 'Document'
    // Only the first root navigation from the empty profile may select a loopback
    // development site. A redirect, iframe or subresource cannot establish or widen it.
    if (!this.#scope && (!document || redirectedRequestId))
      blocked()
    const url = checkedUrl(request.url, this.#scope)
    if (document)
      this.#scope = isLoopbackBrowserUrl(url.href) ? url.origin : 'public'
    const depth = redirectedRequestId ? this.#redirects.get(redirectedRequestId) : 0
    if (depth === undefined)
      blocked()
    if (redirectedRequestId)
      this.#redirects.delete(redirectedRequestId)

    active.throwIfAborted()
    await this.#context.authorize(url.href, 'access', active, document ? undefined : { subresource: true })
    // The attachment may outlive the document that requested this approval.
    active.throwIfAborted()
    this.#context.assertCurrent()
    const signal = AbortSignal.any([active, AbortSignal.timeout(30_000)])
    signal.throwIfAborted()
    // DesktopNetwork.get omits credentials and returns redirects without following
    // them. Never copy the browser's Cookie, Authorization or other request headers.
    const response = await this.#get(url.href, { signal })
    try {
      signal.throwIfAborted()
      if (response.redirected || isFileDownload(response.headers) || response.status < 200 || response.status === 304)
        blocked()
      const responseHeaders = Array.from(response.headers, ([name, value]) => ({ name, value }))
        .filter(header => RESPONSE_HEADERS.has(header.name))
      let body = ''
      if (REDIRECTS.has(response.status)) {
        const location = response.headers.get('location')
        if (depth >= 5 || !location)
          blocked()
        const destination = checkedUrl(new URL(location, url).href, this.#scope)
        this.#redirects.set(requestId, depth + 1)
        responseHeaders.push({ name: 'location', value: destination.href })
      }
      else {
        const bytes = await readResponseBytes(response, RESPONSE_LIMIT, signal)
        this.#bytes += bytes.byteLength
        if (this.#bytes > SESSION_LIMIT)
          blocked()
        body = Buffer.from(bytes).toString('base64')
      }
      signal.throwIfAborted()
      this.#context.assertCurrent()
      await this.#connection.command('Fetch.fulfillRequest', { requestId, responseCode: response.status, responseHeaders, body }, this.#session)
    }
    finally {
      await response.body?.cancel().catch(() => {})
    }
  }
}
