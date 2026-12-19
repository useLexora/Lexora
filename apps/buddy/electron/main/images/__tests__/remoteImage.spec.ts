import { Buffer } from 'node:buffer'
import { createServer } from 'node:http'
import { expect, it, vi } from 'vitest'
import { ImagePreviewSession } from '../ImagePreviewSession'
import { readPublicImage, remoteImageReader } from '../remoteImage'

const gif = Buffer.from('474946383961010001008000000080e9e84b2521ff0b4e45545343415045322e30030100000021f904000a0000002c000000000100010000020244010021f904000a0000002c00000000010001000002024c01003b', 'hex')
const source = new URL('https://example.org/animation.gif')
const resolve = async () => [{ address: '93.184.216.34' }]
const redirect = (location: string) => new Response(null, { status: 302, headers: { location } })

it('retains all frames of a public GIF without CORS and pins each redirect to a checked address', async () => {
  const get = vi.fn().mockResolvedValueOnce(redirect('https://cdn.example.org/image')).mockResolvedValueOnce(new Response(gif, { headers: { 'content-type': 'image/gif' } }))
  const dns = vi.fn(resolve)
  const session = new ImagePreviewSession()
  const opened = await session.open('a', source.href, 'animation.gif', (url, signal) => readPublicImage(url, signal, get, dns))
  expect(dns.mock.calls).toEqual([['example.org'], ['cdn.example.org']])
  expect(get.mock.calls.map(args => args[1])).toEqual(['93.184.216.34', '93.184.216.34'])
  expect(opened.name).toBe('animation.gif')
  expect(Buffer.from(await session.current('a').image.arrayBuffer())).toEqual(gif)
  expect(get).toHaveBeenCalledTimes(2)
})

it.each(['http://example.org/a.png', 'https://user:pass@example.org/a.jpg', 'https://127.0.0.1/x', 'https://[::1]/x', 'https://host.local/x', 'https://example.org:8080/x', 'file:///tmp/image'])('rejects redirects to %s', async (location) => {
  const get = vi.fn().mockResolvedValueOnce(redirect(location))
  await expect(readPublicImage(source, new AbortController().signal, get, resolve)).rejects.toThrow()
  expect(get).toHaveBeenCalledTimes(1)
})

it('stops before a private DNS result or an excessive redirect', async () => {
  const get = vi.fn(async () => redirect('/again'))
  await expect(readPublicImage(source, new AbortController().signal, get, async () => [{ address: '10.0.0.1' }])).rejects.toThrow()
  expect(get).not.toHaveBeenCalled()
  await expect(readPublicImage(source, new AbortController().signal, get, resolve)).rejects.toThrow()
  expect(get).toHaveBeenCalledTimes(6)
})

it.each(['image/png', 'image/svg+xml', 'text/html'])('does not expose disguised or active %s content', async (type) => {
  const load = async () => new Response('<html>Sign in</html>', { headers: { 'content-type': type } })
  await expect(new ImagePreviewSession().open('a', source.href, undefined, load)).rejects.toThrow()
})

it('enforces the network byte limit while reading an unknown-length stream', async () => {
  const chunk = new Uint8Array(1024 * 1024)
  const cancel = vi.fn()
  const load = async () => new Response(new ReadableStream({ pull: controller => controller.enqueue(chunk), cancel }), { headers: { 'content-type': 'image/png' } })
  await expect(new ImagePreviewSession().open('a', source.href, undefined, load)).rejects.toThrow()
  expect(cancel).toHaveBeenCalledOnce()
})

it('honors cancellation while DNS is still pending', async () => {
  const get = vi.fn()
  const controller = new AbortController()
  const pending = readPublicImage(source, controller.signal, get, () => new Promise(() => {}))
  controller.abort()
  await expect(pending).rejects.toThrow()
  expect(get).not.toHaveBeenCalled()
})

it('asks the configured proxy to connect to the verified address, without a second hostname lookup', async () => {
  const proxy = createServer()
  const targets: string[] = []
  proxy.on('connect', (request, socket) => {
    targets.push(request.url!)
    socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n')
  })
  await new Promise<void>(ready => proxy.listen(0, '127.0.0.1', ready))
  try {
    const address = proxy.address()
    if (!address || typeof address === 'string')
      throw new Error('Test proxy did not start')
    const read = remoteImageReader({ proxyUrl: `http://127.0.0.1:${address.port}`, assertAvailable: vi.fn() }, resolve)
    await expect(read(source, AbortSignal.timeout(3000))).rejects.toThrow()
    expect(targets).toEqual(['93.184.216.34:443'])
  }
  finally {
    proxy.close()
  }
})
