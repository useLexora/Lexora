import type { Certificate } from 'electron'
import type { DesktopBrowserCertificateResponse } from '../../../shared/browser/browserDesktopApi'
import type { BrowserCertificateInteraction } from '../../../shared/browser/browserInteraction'
import type { BrowserPageSession } from './BrowserPageSession'
import type { BrowserSecuritySession } from './BrowserSecurityPolicy'
import { randomUUID, X509Certificate } from 'node:crypto'
import { BROWSER_INTERACTION_TIMEOUT_MS, browserCertificateInteractionSchema } from '../../../shared/browser/browserInteraction'

const TRUST_DURATION_MS = 60 * 60_000
const TRUSTABLE = new Set(['ERR_CERT_AUTHORITY_INVALID', 'ERR_CERT_COMMON_NAME_INVALID', 'ERR_CERT_DATE_INVALID'])

// Chromium 在分区内复用 TLS 连接，后续请求可能没有 certificate-error。这里只记录风险，绝不共享批准。
const pooledExceptions = new WeakMap<BrowserSecuritySession, Map<string, BrowserCertificateInteraction>>()

type Reply = (trusted: boolean) => void
interface Exception {
  id: string
  info: BrowserCertificateInteraction
}
interface Grant extends Exception {
  expiresAt: number
  timer: ReturnType<typeof setTimeout>
}

function certificateInfo(url: URL, error: string, certificate: Pick<Certificate, 'data' | 'fingerprint'>): BrowserCertificateInteraction | undefined {
  if (url.protocol !== 'https:' || url.username || url.password)
    return
  try {
    const fingerprint = certificate.data
      ? new X509Certificate(certificate.data).fingerprint256
      : certificate.fingerprint
    const result = browserCertificateInteractionSchema.safeParse({
      kind: 'certificate',
      origin: url.origin,
      error: error.replace(/^net::/, ''),
      fingerprint: fingerprint.replaceAll(':', '').toUpperCase(),
    })
    return result.data
  }
  catch {
    return undefined
  }
}

function matches(a: BrowserCertificateInteraction | undefined, b: BrowserCertificateInteraction): boolean {
  return a?.origin === b.origin && a.error === b.error && a.fingerprint === b.fingerprint
}

function sameRequest(target: string | undefined, url: URL) {
  return target?.split('#', 1)[0] === url.href.split('#', 1)[0]
}

export class BrowserCertificates {
  readonly #session: BrowserPageSession
  readonly #isCurrent: () => boolean
  readonly #grants = new Map<string, Grant>()
  #pending?: { id: string, startedAt: number, finish: (allowed: boolean, cancelled?: boolean) => boolean }
  #document?: Exception
  #provisional?: Exception
  #paused = 0

  constructor(session: BrowserPageSession, isCurrent: () => boolean) {
    this.#session = session
    this.#isCurrent = isCurrent
  }

  get document() {
    return this.#document?.info
  }

  get expired(): boolean {
    return !!this.#document && this.#grant(this.#document.info)?.id !== this.#document.id
  }

  get navigationTime(): number {
    return (this.#pending?.startedAt ?? Date.now()) - this.#paused
  }

  #grant(info: BrowserCertificateInteraction) {
    const grant = this.#grants.get(info.origin)
    return grant && grant.expiresAt > Date.now() && matches(grant.info, info) ? grant : undefined
  }

  #trust(info: BrowserCertificateInteraction): Grant {
    const previous = this.#grants.get(info.origin)
    if (previous)
      clearTimeout(previous.timer)
    const grant: Grant = {
      id: randomUUID(),
      info,
      expiresAt: Date.now() + TRUST_DURATION_MS,
      timer: setTimeout(() => this.#expire(grant), TRUST_DURATION_MS),
    }
    this.#grants.set(info.origin, grant)
    return grant
  }

  #expire(grant: Grant) {
    if (this.#grants.get(grant.info.origin) !== grant)
      return
    this.#grants.delete(grant.info.origin)
    clearTimeout(grant.timer)
    if (this.#session.state.certificate?.status === 'trusted' && this.#document?.id === grant.id) {
      this.#session.cancelPasswordRequest()
      this.#projectDocument()
      this.#session.publish()
    }
  }

  #projectDocument() {
    const { state } = this.#session
    if (!this.#document)
      delete state.certificate
    else if (this.expired)
      state.certificate = { status: 'expired', info: this.#document.info }
    else
      state.certificate = { status: 'trusted', id: this.#document.id, info: this.#document.info }
  }

  cancel() {
    this.#pending?.finish(false, true)
  }

  start() {
    this.cancel()
    this.#provisional = undefined
    this.#projectDocument()
  }

  commit(url: string) {
    this.cancel()
    const origin = new URL(url).origin
    const info = this.#session.page && pooledExceptions.get(this.#session.page.session)?.get(origin)
    this.#document = this.#provisional?.info.origin === origin ? this.#provisional : undefined
    if (!this.#document && info)
      this.#document = { info, id: randomUUID() }
    this.#provisional = undefined
    this.#projectDocument()
  }

  dispose() {
    this.cancel()
    for (const grant of this.#grants.values())
      clearTimeout(grant.timer)
    this.#grants.clear()
    this.#document = undefined
    this.#provisional = undefined
    delete this.#session.state.certificate
  }

  respond({ action, pageId, id }: DesktopBrowserCertificateResponse): boolean {
    const { state } = this.#session
    const current = state.certificate
    if (state.pageId !== pageId || !current || !('id' in current) || current.id !== id)
      return false
    if (action !== 'revoke') {
      if (current.status !== 'pending' || this.#pending?.id !== id)
        return false
      const trusted = this.#pending.finish(action === 'trust')
      return action === 'reject' || trusted
    }
    const grant = this.#grant(current.info)
    if (current.status !== 'trusted' || grant?.id !== id || this.#document?.id !== id)
      return false
    this.#expire(grant)
    return true
  }

  beforeRequest(rawUrl: string, main: boolean, reply: Reply) {
    const page = this.#session.page
    const risks = page && pooledExceptions.get(page.session)
    const url = risks && URL.parse(rawUrl)
    const info = url && risks.get(url.origin)
    if (!info)
      return reply(true)
    this.#authorize(url, info, main, reply)
  }

  onError(event: { preventDefault: () => void }, rawUrl: string, error: string, certificate: Certificate, reply: Reply, main: boolean) {
    const url = URL.parse(rawUrl)
    const info = url ? certificateInfo(url, error, certificate) : undefined
    if (!url || !info || !TRUSTABLE.has(info.error)) {
      if (main && url && ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password)
        this.#deny(url, error, info)
      return reply(false)
    }
    event.preventDefault()
    this.#authorize(url, info, main, reply)
  }

  #deny(url: URL, error: string, info?: BrowserCertificateInteraction) {
    const { state } = this.#session
    if (state.pendingUrl && !sameRequest(state.pendingUrl, url))
      return
    state.error = { code: 'BROWSER_CERTIFICATE_ERROR', message: error.slice(0, 1_024) }
    state.status = 'error'
    state.url = url.href
    state.certificate = info ? { status: 'blocked', info } : undefined
    this.#session.publish()
  }

  #authorize(url: URL, info: BrowserCertificateInteraction, main: boolean, reply: Reply) {
    const session = this.#session
    const { page, state, navigationSequence, documentVersion } = session
    if (!page || page.isDestroyed() || !this.#isCurrent())
      return reply(false)
    const grant = this.#grant(info)
    if (!main)
      return reply(!!grant && (this.#document?.id === grant.id || this.#provisional?.id === grant.id))
    if (this.#pending || state.status !== 'loading' || !sameRequest(state.pendingUrl, url))
      return reply(false)
    const priorGrant = this.#grants.get(info.origin)
    if (priorGrant && !grant)
      this.#expire(priorGrant)
    const pool = pooledExceptions.get(page.session) ?? new Map<string, BrowserCertificateInteraction>()
    pooledExceptions.set(page.session, pool)
    const previous = pool.get(info.origin)
    const accept = (exception: Grant) => {
      this.#provisional = exception
      pool.set(info.origin, info)
      reply(true)
    }
    if (grant)
      return accept(grant)
    const { pageId, controller, controlEpoch, workState } = state
    const agent = controller === 'agent' || workState === 'working'
    const id = randomUUID()
    const abort = new AbortController()
    const startedAt = Date.now()
    let timer: ReturnType<typeof setTimeout>
    const finish = (allowed: boolean, cancelled = false) => {
      if (this.#pending?.id !== id)
        return false
      this.#pending = undefined
      clearTimeout(timer)
      this.#paused += Date.now() - startedAt
      abort.abort()
      if (!agent)
        this.#projectDocument()
      const current = !cancelled && this.#isCurrent() && session.page === page && !page.isDestroyed()
        && navigationSequence === session.navigationSequence && documentVersion === session.documentVersion
        && session.stoppedNavigationSequence !== navigationSequence && state.pageId === pageId
        && state.controller === controller && state.controlEpoch === controlEpoch && state.workState === workState
        && state.status === 'loading' && sameRequest(state.pendingUrl, url)
      if (!current || !allowed || Date.now() - startedAt >= BROWSER_INTERACTION_TIMEOUT_MS
        || (pool.get(info.origin) !== previous && !matches(pool.get(info.origin), info))) {
        if (current)
          this.#deny(url, info.error, info)
        reply(false)
        return false
      }
      accept(this.#trust(info))
      session.publish()
      return true
    }
    timer = setTimeout(finish, BROWSER_INTERACTION_TIMEOUT_MS, false)
    this.#pending = { id, startedAt, finish }
    if (agent) {
      void session.networkAuthorization.requestCertificate(info, abort.signal).then(finish, () => finish(false))
    }
    else {
      state.certificate = { status: 'pending', id, info }
      session.publish()
    }
  }
}
