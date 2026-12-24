import type { Session } from 'electron'
import type { WebResourceFact } from '../../../../shared/network/webProtocol'
import type { RuntimeRpcPeerContract } from '../../../../shared/runtime/rpcPeer'
import type { HostWebRequest } from '../HostWebNetwork'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { setImmediate } from 'node:timers/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HostWebNetwork } from '../HostWebNetwork'
import { HostWebService } from '../HostWebService'
import { renderWebDocument } from '../WebRenderHost'

const native = vi.hoisted(() => ({
  open: vi.fn<new (options: { webPreferences: { session: Partition } }) => RenderWindow>(),
  partition: vi.fn<() => Partition>(),
}))
vi.mock('electron', () => ({ BrowserWindow: native.open, session: { fromPartition: native.partition } }))

const url = 'https://example.com/page'
const html = '<html>rendered</html>'

class Partition extends EventEmitter {
  readonly handlers = new Map<string, (request: Request) => Promise<Response>>()
  readonly protocol = {
    handle: (scheme: string, handler: (request: Request) => Promise<Response>) => this.handlers.set(scheme, handler),
    unhandle: (scheme: string) => this.handlers.delete(scheme),
  }

  readonly webRequest = { onBeforeRequest() {} }
  disconnected = false
  setSpellCheckerLanguages() {}
  setSpellCheckerEnabled() {}
  setPermissionCheckHandler() {}
  setPermissionRequestHandler() {}
  setDevicePermissionHandler() {}
  async clearStorageData() {}
  async clearCache() {}
  async closeAllConnections() { this.disconnected = true }
}

class RenderWindow extends EventEmitter {
  readonly partition: Partition
  destroyed = false
  stopped = false
  inProtocol = false
  destroyedInProtocol = false
  responseStatus?: number
  readonly webContents = Object.assign(new EventEmitter(), {
    setWindowOpenHandler() {},
    debugger: { attach() {}, async sendCommand() {} },
    loadURL: async (target: string) => {
      if (target === 'about:blank')
        return
      this.inProtocol = true
      const response = await this.partition.handlers.get('https')!(new Request(target))
      this.responseStatus = response.status
      this.inProtocol = false
    },
    getURL: () => url,
    executeJavaScript: async () => html,
    stop: () => { this.stopped = true },
    close: () => this.destroy(),
  })

  constructor(partition: Partition) {
    super()
    this.partition = partition
  }

  isDestroyed() { return this.destroyed }
  destroy() {
    this.destroyedInProtocol = this.inProtocol
    this.destroyed = true
    this.emit('closed')
  }
}

function fixture(options: { open?: (window: RenderWindow, index: number) => void, request?: HostWebRequest } = {}) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] })
  const shared = new Partition()
  const windows: RenderWindow[] = []
  let peak = 0
  native.partition.mockImplementation(() => new Partition())
  native.open.mockImplementation(class extends RenderWindow {
    constructor({ webPreferences }: { webPreferences: { session: Partition } }) {
      super(webPreferences.session)
      options.open?.(this, windows.length)
      windows.push(this)
      peak = Math.max(peak, windows.filter(page => !page.destroyed).length)
    }
  })
  const network = new HostWebNetwork(shared as unknown as Session, options.request ?? (async (_session, _input, _signal, track) => {
    track?.(Promise.resolve())
    return new Response(html)
  }))
  const facts: WebResourceFact[] = []
  const service = new HostWebService({ network, report: fact => facts.push(fact) })
  const scope = service.scope({ request: async () => ({ ok: true, executionMs: 20_000 }), notify() {} } as unknown as RuntimeRpcPeerContract)
  const render = (parent?: AbortSignal, executionMs = 20_000) => scope.run('render', {
    requestId: randomUUID(),
    budget: { operationId: randomUUID(), deadline: Date.now() + 120_000, executionMs },
  }, parent, (signal, track, cleaning) => renderWebDocument(network, url, signal, async () => {}, track, cleaning))
  return {
    service,
    shared,
    render,
    windows,
    facts,
    get peak() { return peak },
  }
}

async function flush() {
  await vi.advanceTimersByTimeAsync(0)
  await setImmediate()
}

afterEach(() => {
  vi.useRealTimers()
  vi.resetAllMocks()
})

describe('isolated render lifecycle', () => {
  it('limits admission to five seconds without shortening execution or starting expired and cancelled jobs', async () => {
    const finish = Promise.withResolvers<string>()
    const host = fixture({ open(window) {
      window.webContents.executeJavaScript = () => finish.promise
    } })
    const running = [host.render(), host.render()]
    const expired = expect(host.render()).rejects.toMatchObject({ code: 'WEB_QUEUE_TIMEOUT' })
    const controller = new AbortController()
    const cancelled = expect(host.render(controller.signal)).rejects.toMatchObject({ code: 'WEB_CANCELLED' })
    await flush()
    expect(host.service.snapshot.render).toEqual({ active: 2, queued: 2 })
    controller.abort()
    await cancelled
    await vi.advanceTimersByTimeAsync(4999)
    expect(host.service.snapshot.render).toEqual({ active: 2, queued: 1 })
    await vi.advanceTimersByTimeAsync(1)
    await expired
    expect(host.service.snapshot.render).toEqual({ active: 2, queued: 0 })
    finish.resolve(html)
    await expect(Promise.all(running)).resolves.toEqual([{ html, url }, { html, url }])
    await host.service.dispose()
    expect(host.windows).toHaveLength(2)
    expect(host.windows.every(page => page.destroyed && page.stopped)).toBe(true)
    expect(host.peak).toBe(2)
  })

  it('recovers from failed and stalled retirement without letting late completion free another lease', async () => {
    const stalled = Promise.withResolvers<void>()
    const hold = Promise.withResolvers<string>()
    const host = fixture({ open(window, index) {
      if (index === 0)
        window.partition.clearStorageData = () => stalled.promise
      else if (index === 1)
        window.partition.clearCache = async () => { throw new Error('private cleanup detail') }
      else
        window.webContents.executeJavaScript = () => hold.promise
    } })
    await Promise.all([host.render(), host.render()])
    await flush()
    expect(host.windows.every(page => page.destroyed && page.partition.disconnected && !page.partition.handlers.size)).toBe(true)
    expect(host.service.snapshot.render.active).toBe(1)
    const next = [host.render(), host.render()]
    await vi.advanceTimersByTimeAsync(1999)
    expect(host.service.snapshot.render).toEqual({ active: 2, queued: 1 })
    await vi.advanceTimersByTimeAsync(1)
    expect(host.service.snapshot.render).toEqual({ active: 2, queued: 0 })
    stalled.resolve()
    await flush()
    expect(host.service.snapshot.render.active).toBe(2)
    expect(host.facts.filter(fact => fact.phase === 'cleanup-failed')).toHaveLength(2)
    expect(host.facts.filter(fact => fact.phase === 'released')).toHaveLength(2)
    expect(JSON.stringify(host.facts)).not.toMatch(/private cleanup|example.com/)
    hold.resolve(html)
    await expect(Promise.all(next)).resolves.toEqual([{ html, url }, { html, url }])
    await host.service.dispose()
    expect(host.service.snapshot.render.active).toBe(0)
    expect(host.peak).toBe(2)
  })

  it('cancels a stalled protocol reply and requires proof of disconnect on its own transport before reuse', async () => {
    const response = Promise.withResolvers<Response>()
    const close = Promise.withResolvers<void>()
    const disconnect = Promise.withResolvers<void>()
    let transport!: Session
    let requestSignal!: AbortSignal
    const host = fixture({ request: (session, _input, signal, track) => {
      transport = session
      requestSignal = signal
      session.closeAllConnections = () => disconnect.promise
      track?.(close.promise)
      return response.promise
    } })
    const controller = new AbortController()
    const cancelled = expect(host.render(controller.signal)).rejects.toMatchObject({ code: 'WEB_CANCELLED' })
    await flush()
    const page = host.windows[0]
    expect(page.inProtocol).toBe(true)
    expect(transport).not.toBe(host.shared)
    expect(transport).not.toBe(page.partition)
    controller.abort()
    await cancelled
    await flush()
    expect(requestSignal.aborted).toBe(true)
    expect(page).toMatchObject({ destroyed: true, stopped: true, destroyedInProtocol: false, responseStatus: 502 })
    await vi.advanceTimersByTimeAsync(2100)
    expect(host.service.snapshot.render.active).toBe(1)
    disconnect.resolve()
    await flush()
    expect(host.service.snapshot.render.active).toBe(0)
    expect(host.shared.disconnected).toBe(false)
    response.resolve(new Response('late'))
    close.resolve()
    await flush()
    expect(host.facts.filter(fact => fact.phase === 'released')).toHaveLength(1)
    await host.service.dispose()
  })

  it('keeps the lease when destroy fails until the fallback actually closes the window', async () => {
    const allowClose = Promise.withResolvers<void>()
    const host = fixture({ open(window) {
      const destroy = window.destroy.bind(window)
      window.destroy = () => {
        throw new Error('destroy failed')
      }
      window.webContents.close = () => {
        void allowClose.promise.then(destroy)
      }
    } })
    await expect(host.render()).resolves.toEqual({ html, url })
    await flush()
    await vi.advanceTimersByTimeAsync(2100)
    expect(host.windows[0].destroyed).toBe(false)
    expect(host.service.snapshot.render.active).toBe(1)
    allowClose.resolve()
    await host.service.dispose()
    expect(host.windows[0].destroyed).toBe(true)
    expect(host.service.snapshot.render.active).toBe(0)
    expect(host.facts.filter(fact => fact.phase === 'cleanup-failed')).toHaveLength(1)
  })

  it('times out a hung page script, destroys it despite stop throwing, and drains queued and running jobs on shutdown', async () => {
    const script = Promise.withResolvers<string>()
    const host = fixture({ open(window) {
      window.webContents.executeJavaScript = () => script.promise
      window.webContents.stop = () => {
        throw new Error('navigation interrupted')
      }
    } })
    const timedOut = expect(host.render(undefined, 100)).rejects.toMatchObject({ code: 'WEB_TIMEOUT' })
    await vi.advanceTimersByTimeAsync(100)
    await timedOut
    await flush()
    expect(host.windows[0].destroyed).toBe(true)
    expect(host.service.snapshot.render.active).toBe(0)
    const jobs = Array.from({ length: 3 }, () => expect(host.render()).rejects.toMatchObject({ code: 'WEB_CANCELLED' }))
    await flush()
    expect(host.service.snapshot.render).toEqual({ active: 2, queued: 1 })
    await Promise.all([host.service.dispose(), ...jobs])
    expect(host.windows).toHaveLength(3)
    expect(host.windows.every(window => window.destroyed)).toBe(true)
    expect(host.service.snapshot.render).toEqual({ active: 0, queued: 0 })
    script.resolve('late')
    await flush()
    expect(host.facts.filter(fact => fact.phase === 'released')).toHaveLength(3)
  })
})
