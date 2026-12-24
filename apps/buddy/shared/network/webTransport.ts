import { WebError } from './webProtocol'

export interface WebResource {
  bytes: Uint8Array
  headers: Headers
  status: number
  url: string
}

export type PublicWebGet = (url: string, signal: AbortSignal, limit?: number, redirects?: 'same-origin') => Promise<WebResource>

export type ProviderWebFetch = (url: string, init: {
  method: 'POST'
  headers: Headers | Record<string, string>
  body: string | Uint8Array
  limit?: number
  signal: AbortSignal
}) => Promise<Response>

export function requireWebSuccess(status: number, headers: Headers, bytes?: Uint8Array): void {
  if (status === 429)
    throw new WebError('WEB_RATE_LIMITED', status)
  if (headers.get('cf-mitigated')?.toLowerCase() === 'challenge')
    throw new WebError('WEB_CHALLENGE', status)
  if (status === 503 && bytes) {
    const start = new TextDecoder().decode(bytes.subarray(0, 16 * 1024))
    if (/<title>\s*(?:just a moment|verify (?:that )?you are human)[. …!]*<\/title>|\bid=["'](?:challenge-form|cf-challenge-running|captcha-form)["']/i.test(start))
      throw new WebError('WEB_CHALLENGE', status)
  }
  if ([401, 403].includes(status))
    throw new WebError('WEB_ACCESS_DENIED', status)
  if (status < 200 || status >= 300)
    throw new WebError('WEB_HTTP_ERROR', status)
}

export async function requireProviderSuccess(response: Response) {
  try {
    requireWebSuccess(response.status, response.headers)
  }
  catch (error) {
    await response.body?.cancel().catch(() => {})
    throw error
  }
}
