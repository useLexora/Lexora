import type { DesktopNetwork } from '../network/DesktopNetwork'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { Readable } from 'node:stream'
import { ProxyAgent, request } from 'undici'
import { isPublicWebAddress, publicWebUrl } from '../../../platform/network/publicWebTransport'

type ResolveHost = (hostname: string) => Promise<{ address: string }[]>
type ImageGet = (url: URL, address: string, signal: AbortSignal) => Promise<Response>

async function resolveAddresses(hostname: string, signal: AbortSignal, resolve: ResolveHost) {
  if (isIP(hostname))
    return [{ address: hostname }]
  const cancelled = Promise.withResolvers<never>()
  const abort = () => cancelled.reject(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  try {
    return await Promise.race([resolve(hostname), cancelled.promise])
  }
  finally {
    signal.removeEventListener('abort', abort)
  }
}

export async function readPublicImage(source: URL, signal: AbortSignal, get: ImageGet, resolve: ResolveHost = hostname => lookup(hostname, { all: true })) {
  let url = source
  for (let redirects = 0; redirects <= 5; redirects++) {
    signal.throwIfAborted()
    if (url.protocol !== 'https:' || url.port || url.href.length > 8192)
      throw new Error('Invalid image URL')
    url = publicWebUrl(url.href)
    const hostname = url.hostname.replace(/^\[|\]$/g, '')
    const addresses = await resolveAddresses(hostname, signal, resolve)
    signal.throwIfAborted()
    if (!addresses.length || addresses.some(({ address }) => !isPublicWebAddress(address)))
      throw new Error('Non-public image address')
    const response = await get(url, addresses[0]!.address, signal)
    if (![301, 302, 303, 307, 308].includes(response.status))
      return response
    await response.body?.cancel()
    const location = response.headers.get('location')
    if (!location)
      throw new Error('Invalid image redirect')
    url = new URL(location, url)
  }
  throw new Error('Too many image redirects')
}

export function remoteImageReader(network: Pick<DesktopNetwork, 'assertAvailable' | 'proxyUrl'>, resolve?: ResolveHost) {
  return (source: URL, signal: AbortSignal) => readPublicImage(source, signal, async (url, address, signal) => {
    network.assertAvailable()
    // CONNECT to the checked numeric address through Lexora's proxy. Keep the
    // original hostname for TLS certificate verification and the Host header.
    const target = new URL(url)
    target.hostname = isIP(address) === 6 ? `[${address}]` : address
    const dispatcher = new ProxyAgent({
      uri: network.proxyUrl,
      requestTls: { servername: isIP(url.hostname.replace(/^\[|\]$/g, '')) ? undefined : url.hostname },
    })
    try {
      const { statusCode, headers, body } = await request(target, {
        dispatcher,
        signal,
        method: 'GET',
        headers: { 'host': url.host, 'accept': 'image/png,image/jpeg,image/gif,image/webp', 'accept-encoding': 'identity' },
      })
      body.once('close', () => {
        void dispatcher.destroy()
      })
      if (statusCode !== 200) {
        body.destroy()
        return new Response(null, { status: statusCode, headers: typeof headers.location === 'string' ? { location: headers.location } : {} })
      }
      const metadata = new Headers()
      for (const key of ['content-type', 'content-length']) {
        const value = headers[key]
        if (typeof value === 'string')
          metadata.set(key, value)
      }
      return new Response(Readable.toWeb(body) as ReadableStream<Uint8Array>, { headers: metadata })
    }
    catch (error) {
      await dispatcher.destroy()
      throw error
    }
  }, resolve)
}
