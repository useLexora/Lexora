import type { Session } from 'electron'
import { rm } from 'node:fs/promises'
import { afterEach, expect, it } from 'vitest'
import { createStore, manifest, reviewPackage } from '../../../../platform/extensions/__tests__/fixtures'
import { ExtensionProtocol } from '../ExtensionProtocol'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

it('restricts channel hosts to data workers and package scripts without changing ordinary plugin worker origins', async () => {
  const { root, store } = await createStore()
  roots.push(root)
  const protocol = new ExtensionProtocol(store)
  const channel = manifest({ apiVersion: 5, executionScope: 'service', permissions: { messageChannels: ['telegram-bot'] }, contributes: { messageChannels: [{ id: 'news', name: 'News', protocol: 'telegram-bot' }] } })
  for (const value of [channel, manifest()]) {
    const endpoint = protocol.register({ manifest: value, revision: 'a'.repeat(64), hashes: {}, source: null }, 'host')
    let respond!: (request: Request) => Promise<Response>
    protocol.install({ protocol: { handle: (_scheme: string, handler: typeof respond) => {
      respond = handler
    } } } as unknown as Session, 'host', endpoint.token)
    const response = await respond(new Request(endpoint.url))
    expect(response.status).toBe(200)
    const directives = response.headers.get('content-security-policy')!.split('; ')
    const origin = `lexora-extension://${endpoint.token}`
    if (value === channel) {
      expect(directives).toEqual(expect.arrayContaining(['default-src \'none\'', 'connect-src \'none\'', 'worker-src data:', `script-src ${origin}/__host.js ${origin}/__package/`, 'sandbox allow-scripts']))
      expect(directives.join('; ')).not.toContain('blob:')
    }
    else {
      expect(directives).toContain(`worker-src ${origin}/__package/ blob:`)
      expect(directives).toContain(`connect-src ${origin}/__package/ ${origin}/__resource/ ${origin}/__selected/`)
    }
    endpoint.dispose()
  }
})

it('serves verified package media with range semantics and invalidates disposed endpoints', async () => {
  const { root, store } = await createStore()
  roots.push(root)
  await store.install((await reviewPackage(root, store, manifest(), { 'clip.mp3': '0123456789' })).token)
  const protocol = new ExtensionProtocol(store)
  const selected = 'selected-file'
  let authorized = true
  const endpoint = protocol.register(store.installed['tests.reader']!.current, 'view', async (id) => {
    if (id !== selected || !authorized)
      throw new Error('EXTENSION_RESOURCE_DENIED')
    return new Response('selected content')
  })
  expect(protocol.validViewUrl(endpoint.url)).toBe(true)
  expect(protocol.validViewUrl(`${endpoint.url}#section`)).toBe(true)
  const host = protocol.register(store.installed['tests.reader']!.current, 'host')
  for (const url of [host.url, new URL('/__view.html', host.url).href, `${endpoint.url}?x`, `${endpoint.url}?x#section`, endpoint.url.replace('://', '://other@'), endpoint.url.replace('/__view.html', ':9999/__view.html'), 'invalid'])
    expect(protocol.validViewUrl(url)).toBe(false)
  host.dispose()
  let respond!: (request: Request) => Promise<Response>
  protocol.install({ protocol: { handle: (_scheme: string, handler: typeof respond) => {
    respond = handler
  } } } as unknown as Session, 'view')
  const url = new URL('/__package/clip.mp3', endpoint.url)
  const part = await respond(new Request(url, { headers: { range: 'bytes=3-6' } }))
  expect(part.status).toBe(206)
  expect(part.headers.get('content-type')).toBe('audio/mpeg')
  expect(part.headers.get('content-length')).toBe('4')
  expect(await part.text()).toBe('3456')
  expect((await respond(new Request(url, { headers: { range: 'bytes=99-' } }))).status).toBe(416)
  const head = await respond(new Request(url, { method: 'HEAD' }))
  expect(head.headers.get('content-length')).toBe('10')
  expect(await head.text()).toBe('')
  const signal = new AbortController().signal
  const file = await store.resources.import('tests.reader', 'download.mp3', 'audio/mpeg', new Response('downloaded media'), signal, () => {})
  const resourceUrl = new URL(`/__resource/${file.id}`, endpoint.url)
  const resource = await respond(new Request(resourceUrl, { headers: { range: 'bytes=0-9' } }))
  expect(resource.status).toBe(206)
  expect(await resource.text()).toBe('downloaded')
  const other = await store.resources.import('tests.other', 'private.mp3', 'audio/mpeg', new Response('private'), signal, () => {})
  expect((await respond(new Request(new URL(`/__resource/${other.id}`, endpoint.url)))).status).toBe(403)
  await store.resources.release('tests.reader', file.id, () => {})
  expect((await respond(new Request(resourceUrl))).status).toBe(403)
  const selectedUrl = new URL(`/__selected/${selected}`, endpoint.url)
  expect(await (await respond(new Request(selectedUrl))).text()).toBe('selected content')
  const otherEndpoint = protocol.register(store.installed['tests.reader']!.current, 'view')
  expect((await respond(new Request(new URL(`/__selected/${selected}`, otherEndpoint.url)))).status).toBe(403)
  authorized = false
  expect((await respond(new Request(selectedUrl))).status).toBe(403)
  authorized = true
  endpoint.dispose()
  expect(protocol.validViewUrl(endpoint.url)).toBe(false)
  expect(protocol.validViewUrl(`${endpoint.url}#section`)).toBe(false)
  expect((await respond(new Request(selectedUrl))).status).toBe(403)
  expect((await respond(new Request(url))).status).toBe(403)
})
