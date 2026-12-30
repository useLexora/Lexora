import type { Session } from 'electron'
import type { ExtensionPackage, ExtensionPackageStore } from '../../../platform/extensions/ExtensionPackageStore'
import { randomUUID } from 'node:crypto'
import { extname } from 'node:path'
import hostSource from 'virtual:extension-runtime/host'
import viewSource from 'virtual:extension-runtime/view'
import { fileRange } from '../../../platform/filesystem/fileRange'
import { extensionResourceMimeType } from '../../../shared/extensions/extensionResources'
import { EXTENSION_PROTOCOL, FILE_ICON_PROTOCOL } from '../../../shared/platform/desktopSchemes'
import { matchesExtensionViewUrl } from '../security/navigationPolicy'

type SelectedResourceReader = (id: string, request: Request, signal: AbortSignal) => Promise<Response>
interface ExtensionEndpoint { token: string, url: string, kind: 'host' | 'view', package: ExtensionPackage, abort: AbortController, readSelected?: SelectedResourceReader }
const codeMime: Record<string, string> = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm' }

export class ExtensionProtocol {
  readonly #store: ExtensionPackageStore
  readonly #endpoints = new Map<string, ExtensionEndpoint>()
  constructor(store: ExtensionPackageStore) { this.#store = store }

  register(pkg: ExtensionPackage, kind: 'host' | 'view', readSelected?: SelectedResourceReader) {
    const token = randomUUID()
    const url = `${EXTENSION_PROTOCOL}://${token}/__${kind}.html`
    const abort = new AbortController()
    this.#endpoints.set(token, { token, url, kind, package: pkg, abort, readSelected })
    return { token, url, dispose: () => {
      abort.abort()
      this.#endpoints.delete(token)
    } }
  }

  install(session: Session, kind: 'host' | 'view', token?: string): () => void {
    session.protocol.handle(EXTENSION_PROTOCOL, request => this.#respond(request, kind, token))
    return () => session.protocol.unhandle(EXTENSION_PROTOCOL)
  }

  validViewUrl(raw: string): boolean {
    try {
      const endpoint = this.#endpoints.get(new URL(raw).hostname)
      return endpoint?.kind === 'view' && matchesExtensionViewUrl(raw, endpoint.url)
    }
    catch { return false }
  }

  async #respond(request: Request, kind: 'host' | 'view', requiredToken?: string): Promise<Response> {
    try {
      const url = new URL(request.url)
      const endpoint = this.#endpoints.get(url.hostname)
      if (!endpoint || endpoint.kind !== kind || (requiredToken && endpoint.token !== requiredToken) || !['GET', 'HEAD'].includes(request.method))
        return new Response(null, { status: 403 })
      const path = decodeURIComponent(url.pathname)
      const origin = `${EXTENSION_PROTOCOL}://${endpoint.token}`
      const csp = kind === 'host' && endpoint.package.manifest.contributes.messageChannels
        ? `default-src 'none'; script-src ${origin}/__host.js ${origin}/__package/; style-src 'unsafe-inline'; worker-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; sandbox allow-scripts`
        : `default-src 'none'; script-src 'wasm-unsafe-eval' ${origin}/__package/ ${origin}/__${kind}.js; style-src ${origin}/__package/ 'unsafe-inline'; img-src ${origin} data: blob:${kind === 'view' ? ` ${FILE_ICON_PROTOCOL}://theme` : ''}; font-src ${origin} data: blob:; media-src ${origin} blob:; connect-src ${origin}/__package/ ${origin}/__resource/ ${origin}/__selected/; object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; worker-src ${origin}/__package/ blob:; ${kind === 'view' ? 'sandbox allow-scripts allow-forms; frame-ancestors lexora-app://renderer http://localhost:1420 http://127.0.0.1:1420' : 'frame-ancestors \'none\''}`
      const headers = { 'content-security-policy': csp, 'access-control-allow-origin': '*', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' }
      if (path.startsWith('/__selected/')) {
        if (kind !== 'view' || !endpoint.readSelected)
          return new Response(null, { status: 403 })
        return await endpoint.readSelected(path.slice('/__selected/'.length), request, AbortSignal.any([endpoint.abort.signal, request.signal]))
      }
      if (path.startsWith('/__resource/')) {
        if (kind !== 'view')
          return new Response(null, { status: 403 })
        return await this.#store.resources.response(endpoint.package.manifest.id, path.slice('/__resource/'.length), request, endpoint.abort.signal, endpoint.package.manifest.permissions.localResources)
      }
      if (path === `/__${kind}.html`) {
        return new Response(`<!doctype html><meta charset="UTF-8"><meta name="viewport" content="width=device-width"><style>:root{--lexora-motion-state-duration:var(--lexora-theme-motion-state-duration,100ms)}@media(prefers-reduced-motion:reduce){:root{--lexora-motion-state-duration:0ms}}*,*::before,*::after{box-sizing:border-box}html,body{margin:0;width:100%;height:100%;min-width:0;min-height:0;font:14px system-ui;color-scheme:light dark;background:transparent}body>main{width:100%;height:100%;min-width:0;min-height:0;padding:0;overflow-wrap:anywhere}button,input,textarea,select{font:inherit}pre{overflow:auto}</style><main></main><script type="module" src="/__${kind}.js"></script>`, { headers: { ...headers, 'content-type': 'text/html; charset=utf-8' } })
      }
      if (path === `/__${kind}.js`)
        return new Response(kind === 'host' ? hostSource : viewSource, { headers: { ...headers, 'content-type': 'text/javascript; charset=utf-8' } })
      if (!path.startsWith('/__package/'))
        return new Response(null, { status: 404 })
      const name = path.slice('/__package/'.length)
      const body = await this.#store.asset(endpoint.package, name)
      if (!this.#endpoints.has(endpoint.token))
        return new Response(null, { status: 410 })
      const type = codeMime[extname(name)] ?? extensionResourceMimeType(extname(name).slice(1))
      const range = fileRange(body.byteLength, request.headers.get('range'))
      return new Response(request.method === 'HEAD' || range.status === 416 ? null : body.subarray(range.start, range.end + 1) as Uint8Array<ArrayBuffer>, { status: range.status, headers: { ...headers, ...range.headers, 'content-type': type } })
    }
    catch { return new Response(null, { status: 403 }) }
  }
}
