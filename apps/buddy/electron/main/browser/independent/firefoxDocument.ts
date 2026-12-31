import type { FirefoxConnection } from './firefoxConnection'
import { z } from 'zod'
import { redactBrowserDiagnosticText } from '../browserPrivacy'
import { BROWSER_READ_FUNCTION } from '../browserReadScript'
import { firefoxError } from './firefoxConnection'

const tree = z.object({ contexts: z.array(z.object({
  context: z.string(),
  parent: z.string().nullable(),
  userContext: z.string(),
  url: z.string(),
})) })
const result = z.object({
  type: z.literal('success'),
  realm: z.string().min(1),
  result: z.object({ type: z.literal('string'), value: z.string() }),
})
const metadata = z.object({ url: z.string().max(4096), title: z.string().max(512), visible: z.boolean(), framed: z.boolean(), ready: z.boolean(), data: z.unknown().optional() })

// Always target a named sandbox (discovery) or that precise document's realm (all subsequent work).
// Selectors, queries and wait text are structured arguments, never interpolated into a declaration.
const inspectDocument = String.raw`function (operation, scope, options, notify) {
  const visible = document.visibilityState === 'visible' && document.documentURI === location.href
  const framed = window.frames.length !== 0 || !!document.querySelector('iframe,frame,object,embed')
  const meta = { url: location.href, title: visible ? document.title.slice(0, 512) : '', visible, framed, ready: document.readyState === 'complete' }
  if (operation === 'stop') {
    if (globalThis.__lexoraGuard?.scope === scope) globalThis.__lexoraGuard.stop()
    return JSON.stringify(meta)
  }
  if (!visible || framed || operation === 'identify') return JSON.stringify(meta)
  if (operation === 'watch') {
    const events = ['pointerdown', 'keydown', 'wheel', 'touchstart', 'input', 'pagehide', 'visibilitychange']
    const stop = () => {
      for (const name of events) window.removeEventListener(name, revoke, true)
      delete globalThis.__lexoraGuard
    }
    function revoke(event) {
      if (!event.isTrusted) return
      stop()
      notify('takeover')
    }
    globalThis.__lexoraGuard?.stop()
    globalThis.__lexoraGuard = { scope, stop }
    for (const name of events) window.addEventListener(name, revoke, true)
  }
  if (globalThis.__lexoraGuard?.scope !== scope || meta.url !== options.url) return JSON.stringify({ ...meta, visible: false })
  if (operation === 'read') {
    const read = (${BROWSER_READ_FUNCTION})
    meta.data = read.call(document, options.mode, options.selector)
  }
  if (operation === 'observe') {
    const root = options.selector ? document.querySelector(options.selector) : document.body
    if (!root) return JSON.stringify(meta)
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    const elements = []
    const blocked = 'script,style,noscript,template,input,textarea,select,option,[contenteditable],[role="textbox"],[role="combobox"],[role="searchbox"],[hidden],[aria-hidden="true"]'
    let visited = 0, bytes = 0, truncated = false, node
    while ((node = walker.nextNode())) {
      if (++visited > 20000) { truncated = true; break }
      const element = node.parentElement
      if (!element || element.closest(blocked) || !element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue
      const name = node.textContent.slice(0, 4096).replace(/\s+/g, ' ').trim()
      if (!name || (options.query && !name.toLowerCase().includes(options.query.toLowerCase()))) continue
      if (elements.length >= options.maxElements || (bytes += name.length) > 65536) { truncated = true; break }
      if (name.length > 1024 || node.length > 4096) truncated = true
      const semantic = element.closest('a[href],button,h1,h2,h3,h4,h5,h6,th,td,li,[role="button"],[role="link"]')
      const role = semantic?.getAttribute('role') === 'button' || semantic?.tagName === 'BUTTON' ? 'button'
        : semantic?.getAttribute('role') === 'link' || semantic?.tagName === 'A' ? 'link'
        : /^H[1-6]$/.test(semantic?.tagName) ? 'heading' : 'text'
      elements.push({ name: name.slice(0, 1024), role })
    }
    meta.data = { elements, truncated }
  }
  return JSON.stringify(meta)
}`

export interface FirefoxDocument {
  context: string
  realm: string
  url: string
  title: string
}

export async function inspect(connection: FirefoxConnection, signal: AbortSignal, doc: Pick<FirefoxDocument, 'context' | 'url'> & { realm?: string }, operation: 'identify' | 'watch' | 'check' | 'observe' | 'read' | 'stop', scope = '', options: object = {}) {
  const response = result.safeParse(await connection.command('script.callFunction', {
    target: doc.realm ? { realm: doc.realm } : { context: doc.context, sandbox: 'lexora-firefox' },
    functionDeclaration: inspectDocument,
    awaitPromise: false,
    arguments: [
      { type: 'string', value: operation },
      { type: 'string', value: scope },
      { type: 'object', value: Object.entries({ ...options, url: doc.url }).map(([key, value]) => [key, { type: typeof value, value }]) },
      ...operation === 'watch' ? [{ type: 'channel', value: { channel: scope } }] : [],
    ],
  }, signal))
  signal.throwIfAborted()
  if (!response.success || (doc.realm && doc.realm !== response.data.realm))
    throw firefoxError('BROWSER_TARGET_STALE')
  const { realm, result: remote } = response.data
  const meta = metadata.safeParse(JSON.parse(remote.value))
  if (!meta.success || meta.data.url !== doc.url || (operation !== 'identify' && !meta.data.visible))
    throw firefoxError('BROWSER_TARGET_STALE')
  // Input in a child browsing context does not bubble into the top-level sandbox. Never
  // inspect that child or continue using an attachment whose takeover guard cannot cover it.
  if (meta.data.framed)
    throw firefoxError('BROWSER_CAPABILITY_UNAVAILABLE')
  return { ...meta.data, realm, title: redactBrowserDiagnosticText(meta.data.title).slice(0, 512) }
}

// Firefox's "default" userContext alone does not rule out private windows. Pin the exact
// startup tab before handing the new window to the user; never enumerate new windows to pick one.
export async function initialTab(connection: FirefoxConnection, signal: AbortSignal) {
  const response = tree.safeParse(await connection.command('browsingContext.getTree', { maxDepth: 0 }, signal))
  const tabs = response.data?.contexts.filter(tab => tab.parent === null && tab.userContext === 'default' && tab.url === 'about:blank')
  if (tabs?.length !== 1)
    throw firefoxError()
  return tabs[0].context
}

export async function selectedDocument(connection: FirefoxConnection, context: string, signal: AbortSignal): Promise<FirefoxDocument> {
  const response = tree.safeParse(await connection.command('browsingContext.getTree', { root: context, maxDepth: 0 }, signal))
  const tab = response.data?.contexts[0]
  if (!tab || tab.context !== context || tab.parent !== null || tab.userContext !== 'default')
    throw firefoxError('BROWSER_TARGET_STALE')
  const url = tab.url
  const parsed = URL.parse(url)
  if (!parsed || !['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || url.length > 4096)
    throw firefoxError('BROWSER_TARGET_REQUIRED')
  const { visible, title, realm } = await inspect(connection, signal, { context, url }, 'identify')
  if (!visible)
    throw firefoxError('BROWSER_TARGET_REQUIRED')
  return { context, url, title, realm }
}
