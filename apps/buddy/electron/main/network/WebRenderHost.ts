import type { Session } from 'electron'
import type { NetworkAuthorizer } from '../../../shared/network/networkAuthorization'
import type { HostWebNetwork } from './HostWebNetwork'
import type { WebResourceTracker } from './HostWebService'
import { setImmediate } from 'node:timers/promises'
import { BrowserWindow } from 'electron'
import { readResponseBytes } from '../../../platform/network/publicWebTransport'
import { WebError } from '../../../shared/network/webProtocol'
import { requireWebSuccess } from '../../../shared/network/webTransport'
import { createNetworkSession } from './createNetworkSession'

const SNAPSHOT_SCRIPT = `new Promise(resolve => {
  let timer;
  const finish = () => {
    clearTimeout(timer);
    clearTimeout(deadline);
    observer.disconnect();
    resolve(document.documentElement.outerHTML.slice(0, 4 * 1024 * 1024 + 1));
  };
  const observer = new MutationObserver(() => { clearTimeout(timer); timer = setTimeout(finish, 800); });
  const deadline = setTimeout(finish, 5000);
  observer.observe(document.documentElement, { subtree: true, childList: true, characterData: true });
  timer = setTimeout(finish, 800);
})`

async function interruptible<T>(signal: AbortSignal, start: () => Promise<T>): Promise<T> {
  signal.throwIfAborted()
  const aborted = Promise.withResolvers<never>()
  const cancel = () => aborted.reject(signal.reason)
  signal.addEventListener('abort', cancel, { once: true })
  try {
    return await Promise.race([start(), aborted.promise])
  }
  finally { signal.removeEventListener('abort', cancel) }
}

function retireRender(window: BrowserWindow | undefined, isolated: Session, transport: Session, pending: Set<Promise<Response>>, requests: Promise<void>[], track: WebResourceTracker) {
  let failed = false
  const attempt = (run: () => void) => {
    try {
      run()
    }
    catch { failed = true }
  }
  const disconnected = Promise.resolve().then(() => transport.closeAllConnections())
  const closed = Promise.all(requests)
  const destroyed = (async () => {
    // Leave Chromium's navigation callback before stopping, and drain protocol replies before destroying.
    await setImmediate()
    if (window && !window.isDestroyed())
      attempt(() => window.webContents.stop())
    await Promise.allSettled(pending)
    if (window && !window.isDestroyed()) {
      const done = Promise.withResolvers<void>()
      window.once('closed', done.resolve)
      attempt(() => window.destroy())
      if (!window.isDestroyed()) {
        await setImmediate()
        if (!window.isDestroyed())
          attempt(() => window.webContents.close({ waitForBeforeUnload: false }))
        await done.promise
      }
    }
  })()
  const retired = destroyed.then(async () => {
    attempt(() => isolated.webRequest.onBeforeRequest((_details, callback) => callback({ cancel: true })))
    for (const scheme of ['http', 'https'])
      attempt(() => isolated.protocol.unhandle(scheme))
    await Promise.all([
      () => isolated.closeAllConnections(),
      () => isolated.clearStorageData(),
      () => isolated.clearCache(),
      () => transport.clearStorageData(),
      () => transport.clearCache(),
    ].map(async run => run()))
    if (failed)
      throw new WebError('WEB_NETWORK_ERROR')
  })
  // Only the disposable transport can prove shutdown independently of missing request close events.
  track(Promise.all([destroyed, Promise.any([closed, disconnected])]), Promise.all([retired, closed, disconnected]))
}

export async function renderWebDocument(network: HostWebNetwork, url: string, signal: AbortSignal, authorize: NetworkAuthorizer, track: WebResourceTracker, cleaning: () => void): Promise<{ html: string, url: string }> {
  await interruptible(signal, () => network.authorizePublicUrl(url))
  signal.throwIfAborted()
  const lifetime = new AbortController()
  signal = AbortSignal.any([signal, lifetime.signal])
  const wait = <T>(start: () => Promise<T>) => interruptible(signal, start)
  const pending = new Set<Promise<Response>>()
  const closed: Promise<void>[] = []
  const trackRequest = (promise: Promise<void>) => {
    closed.push(promise)
    void promise.catch(() => {})
  }
  const isolated = createNetworkSession('buddy-web-render')
  const transport = createNetworkSession('buddy-web-render-network')
  let window: BrowserWindow | undefined
  try {
    for (const current of [isolated, transport]) {
      current.setPermissionCheckHandler(() => false)
      current.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
      current.setDevicePermissionHandler(() => false)
    }
    isolated.on('will-download', event => event.preventDefault())
    window = new BrowserWindow({
      show: false,
      width: 1280,
      height: 900,
      webPreferences: {
        session: isolated,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        backgroundThrottling: false,
        spellcheck: false,
        disableDialogs: true,
        navigateOnDragDrop: false,
      },
    })
    const page = window.webContents
    page.setWindowOpenHandler(() => ({ action: 'deny' }))
    page.on('will-attach-webview', event => event.preventDefault())
    const mainRequests = new Set([url])
    let mainError: WebError | undefined
    let requests = 0
    let totalBytes = 0
    isolated.webRequest.onBeforeRequest((details, callback) => {
      if (details.resourceType === 'mainFrame')
        mainRequests.add(details.url)
      callback({ cancel: signal.aborted || !(details.url === 'about:blank' || /^(?:https?:|data:|blob:)/.test(details.url)) || details.resourceType === 'webSocket' })
    })
    for (const scheme of ['http', 'https']) {
      isolated.protocol.handle(scheme, (request) => {
        const task = wait(async () => {
          if (request.method !== 'GET' || ++requests > 80)
            throw new WebError('WEB_URL_BLOCKED')
          const result = await network.fetch({ url: request.url, method: 'GET', headers: {}, scope: 'public' }, signal, { redirect: 'manual', authorize, track: trackRequest, session: transport })
          signal.throwIfAborted()
          if ([301, 302, 303, 307, 308].includes(result.response.status))
            return result.response
          if (mainRequests.has(request.url))
            requireWebSuccess(result.response.status, result.response.headers)
          const bytes = await readResponseBytes(result.response, 4 * 1024 * 1024, signal)
          totalBytes += bytes.byteLength
          if (totalBytes > 16 * 1024 * 1024)
            throw new WebError('WEB_RESPONSE_TOO_LARGE')
          const headers = new Headers(result.response.headers)
          for (const key of ['set-cookie', 'content-encoding', 'content-length', 'transfer-encoding'])
            headers.delete(key)
          return new Response([204, 205, 304].includes(result.response.status) ? null : Uint8Array.from(bytes), { status: result.response.status, headers })
        }).catch((error) => {
          if (mainRequests.has(request.url))
            mainError = error instanceof WebError ? error : new WebError('WEB_NETWORK_ERROR')
          return new Response('', { status: 502 })
        }).finally(() => pending.delete(task))
        pending.add(task)
        return task
      })
    }
    await wait(() => page.loadURL('about:blank'))
    signal.throwIfAborted()
    page.debugger.attach('1.3')
    await wait(() => page.debugger.sendCommand('Page.enable'))
    await wait(() => page.debugger.sendCommand('Page.setInterceptFileChooserDialog', { enabled: true, cancel: true }))
    await wait(() => page.loadURL(url))
    if (mainError)
      throw mainError
    const html: unknown = await wait(() => page.executeJavaScript(SNAPSHOT_SCRIPT))
    signal.throwIfAborted()
    if (mainError)
      throw mainError
    if (typeof html !== 'string')
      throw new WebError('WEB_INVALID_RESPONSE')
    if (html.length > 4 * 1024 * 1024)
      throw new WebError('WEB_RESPONSE_TOO_LARGE')
    const finalUrl = (await wait(() => network.authorizePublicUrl(page.getURL()))).href
    await wait(() => authorize(finalUrl, 'access', signal))
    signal.throwIfAborted()
    return { html, url: finalUrl }
  }
  finally {
    cleaning()
    lifetime.abort(new WebError('WEB_CANCELLED'))
    retireRender(window, isolated, transport, pending, closed, track)
  }
}
