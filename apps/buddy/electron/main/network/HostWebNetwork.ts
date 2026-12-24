import type { Session } from 'electron'
import type { NetworkAuthorizer } from '../../../shared/network/networkAuthorization'
import type { WebNetworkRequest } from '../../../shared/network/webProtocol'
import { Buffer } from 'node:buffer'
import { publicWebUrl } from '../../../platform/network/publicWebTransport'
import { isFileDownload } from '../../../shared/network/networkAuthorization'
import { WebError } from '../../../shared/network/webProtocol'
import { requestThroughHost } from './requestThroughHost'

export type HostWebRequest = (session: Session, input: Parameters<typeof requestThroughHost>[1], signal: AbortSignal, track?: (closed: Promise<void>) => void) => Promise<Response>

export class HostWebNetwork {
  readonly session: Session
  readonly #request: HostWebRequest

  constructor(session: Session, request: HostWebRequest = (session, input, signal, track) => requestThroughHost(session, input, signal, undefined, track)) {
    this.session = session
    this.#request = request
  }

  async authorizePublicUrl(raw: string): Promise<URL> {
    return publicWebUrl(raw)
  }

  async fetch(input: Pick<WebNetworkRequest, 'body' | 'bytes' | 'headers' | 'method' | 'scope' | 'url' | 'redirects'>, signal: AbortSignal, options: { redirect?: 'manual', authorize: NetworkAuthorizer, track?: (closed: Promise<void>) => void, session?: Session }): Promise<{ response: Response, url: string }> {
    let url = new URL(input.url)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
      throw new WebError('WEB_URL_BLOCKED')
    if (input.scope === 'public' ? input.method !== 'GET' || input.body !== undefined || input.bytes !== undefined : input.method !== 'POST')
      throw new WebError('WEB_URL_BLOCKED')
    for (let redirect = 0; redirect <= 5; redirect++) {
      signal.throwIfAborted()
      if (input.scope === 'public')
        url = await this.authorizePublicUrl(url.href)
      await options.authorize(url.href, 'access', signal)
      signal.throwIfAborted()
      const response = await this.#request(options.session ?? this.session, { url: url.href, method: input.method, headers: input.headers, body: input.bytes === undefined ? input.body : Buffer.from(input.bytes) }, signal, options.track)
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        await response.body?.cancel()
        const location = response.headers.get('location')
        if (input.scope !== 'public' || !location)
          throw new WebError('WEB_HTTP_ERROR', response.status)
        const target = new URL(location, url)
        if (input.redirects === 'same-origin' && target.origin !== url.origin)
          throw new WebError('WEB_URL_BLOCKED')
        if (options?.redirect === 'manual') {
          await this.authorizePublicUrl(target.href)
          return { response: new Response(null, { status: response.status, headers: { location: target.href } }), url: url.href }
        }
        url = target
        continue
      }
      try {
        signal.throwIfAborted()
        if (isFileDownload(response.headers))
          await options.authorize(url.href, 'download', signal)
        signal.throwIfAborted()
        return { response, url: url.href }
      }
      catch (error) {
        await response.body?.cancel().catch(() => {})
        throw error
      }
    }
    throw new WebError('WEB_INVALID_RESPONSE')
  }
}
