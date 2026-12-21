import type { BrowserReadOptions, BrowserReadSource } from '../../../../shared/browser/reading'
import { describe, expect, it, vi } from 'vitest'
import { browserReadOptionsSchema } from '../../../../shared/browser/reading'
import { BrowserContentReader } from '../BrowserContentReader'
import { BrowserDebugger } from '../BrowserDebugger'
import { BrowserPageDiagnostics } from '../BrowserPageDiagnostics'

const PAGE_ID = 'ed312709-baf9-44b3-a292-108055838477'
const SESSION_ID = '6f828cc1-6549-4245-b26e-43b2917c9281'
const OBSERVATION_ID = 'b3a5d63b-17b7-4b5a-863a-37f135e297d4'
const identity = { pageId: PAGE_ID, sessionId: SESSION_ID, status: 'ready' as const, title: 'Fixture', url: 'https://example.com/report?token=private' }

function fixture(source: BrowserReadSource) {
  let now = 0
  const reader = new BrowserContentReader(() => now, 1_000)
  const connection = new BrowserDebugger({
    attach() {},
    detach() {},
    isAttached: () => true,
    sendCommand: vi.fn(async (method) => {
      if (method === 'DOM.getDocument')
        return { root: { backendNodeId: 1 } }
      if (method === 'Page.getFrameTree')
        return { frameTree: { frame: { id: 'main-frame' } } }
      if (method === 'Page.createIsolatedWorld')
        return { executionContextId: 7 }
      if (method === 'DOM.resolveNode')
        return { object: { objectId: 'root' } }
      if (method === 'Runtime.callFunctionOn')
        return { result: { value: structuredClone(source) } }
      return {}
    }),
  })
  const context = { assertCurrent() {}, connection, diagnostics: new BrowserPageDiagnostics(), documentRevision: 0, resolveTarget: () => ({ actions: [], backendDOMNodeId: 9, frameId: 'main-frame', name: '', role: 'heading' }) }
  const read = (options: BrowserReadOptions = {}) => reader.read({ ...identity, ...options }, context)
  return { context, read, reader, advance: () => {
    now += 1_001
  } }
}

describe('browser content reading', () => {
  it('paginates a captured UTF-8 read within the protocol budget without losing or mixing content', async () => {
    const original = Array.from({ length: 35 }, (_, index) => ({ kind: 'text' as const, text: `${index}:${'界'.repeat(2_000)}` }))
    const source = { items: [...original], sourceTruncated: false, url: identity.url }
    const { read, reader } = fixture(source)
    try {
      let page = await read()
      const items = [...page.items]
      expect(page.url).toBe('https://example.com/report')
      expect(page.cursor).toBeDefined()
      source.items = [{ kind: 'text', text: 'Later page content' }]
      while (page.cursor) {
        page = await read({ cursor: page.cursor })
        expect(new TextEncoder().encode(JSON.stringify(page)).byteLength).toBeLessThanOrEqual(32 * 1_024)
        items.push(...page.items)
      }
      expect(items).toEqual(original)
      expect(page.truncated).toBe(false)
    }
    finally { reader.clear() }
  })

  it('rejects foreign and expired cursors and preserves URL redaction metadata', async () => {
    const { read, reader, advance, context } = fixture({
      items: [{ kind: 'link', text: 'Report', url: identity.url }, { kind: 'link', text: 'Next', url: 'https://example.com/next' }],
      sourceTruncated: false,
      url: identity.url,
    })
    try {
      const first = await read({ mode: 'links', maxItems: 1 })
      expect(first.items).toEqual([{ kind: 'link', text: 'Report', url: 'https://example.com/report', urlRedacted: true }])
      await expect(reader.read({ ...identity, pageId: OBSERVATION_ID, cursor: first.cursor }, context)).rejects.toMatchObject({ code: 'BROWSER_TARGET_STALE' })
      advance()
      await expect(read({ cursor: first.cursor })).rejects.toMatchObject({ code: 'BROWSER_TARGET_STALE' })
    }
    finally { reader.clear() }
  })

  it('limits and sanitizes the active page log before filtering and freezes paged request summaries', async () => {
    const { context, read, reader } = fixture({ items: [], sourceTruncated: false, url: identity.url })
    const { diagnostics } = context
    const log = (message: string) => diagnostics.log({ level: 'warning', lineNumber: 7, sourceId: 'https://app.example/site.js?name=private', message })
    try {
      log('before capture')
      diagnostics.setRecording(true)
      expect((await read({ mode: 'console' })).items).toEqual([])
      for (let n = 0; n < 205; n++)
        log(`Event ${n}`)
      log('session_id=private')
      log('Authorization: Bearer private')
      log('{"access_token":"private"}')
      log('password%3Dprivate')
      log('Fetch https://user:private@app.example/path?x=private#private')
      const logs = await reader.read({ ...identity, title: 'Page https://example.com/report?user=private#anchor', mode: 'console', maxItems: 5 }, context)
      expect(logs).toMatchObject({
        sourceTruncated: true,
        truncated: true,
        recordingSince: expect.any(Number),
        title: 'Page https://example.com/report',
        items: [{ message: 'Fetch https://app.example/path', line: 7, source: 'https://app.example/site.js' }, ...Array.from({ length: 4 }, () => ({ message: '[redacted]' }))],
      })
      expect(JSON.stringify(logs)).not.toContain('private')
      expect((await read({ mode: 'console', filter: 'PRIVATE' })).items).toEqual([])
      expect((await read({ mode: 'console', filter: 'event 204' })).items).toHaveLength(1)

      const request = { id: 1, method: 'GET', url: 'https://app.example/api?x=private', resourceType: 'xhr' }
      diagnostics.startRequest(request)
      diagnostics.finishRequest(1, 'redirected', { status: 302 })
      diagnostics.startRequest({ ...request, url: 'https://app.example/next#private' })
      diagnostics.startRequest({ ...request, id: 2 })
      diagnostics.finishRequest(2, 'failed', { error: 'net::ERR_ABORTED' })
      const first = await read({ mode: 'network', maxItems: 1 })
      expect(first.items).toMatchObject([{ kind: 'network', state: 'failed', error: 'net::ERR_ABORTED', url: 'https://app.example/api' }])
      diagnostics.finishRequest(1, 'completed', { status: 200, fromCache: false })
      expect((await read({ cursor: first.cursor })).items).toMatchObject([
        { state: 'pending', url: 'https://app.example/next' },
        { state: 'redirected', status: 302 },
      ])
      expect((await read({ mode: 'network', filter: '200' })).items).toMatchObject([{ state: 'completed', status: 200 }])
      diagnostics.reset()
      diagnostics.finishRequest(1, 'failed', { error: 'net::ERR_ABORTED' })
      expect((await read({ mode: 'network' })).items).toEqual([])
    }
    finally { reader.clear() }
  })

  it('rejects mismatched frame references and read inputs that combine separate scopes', async () => {
    const { read, reader } = fixture({ items: [], sourceTruncated: false, url: identity.url })
    try {
      await expect(read({ target: { documentRevision: 0, frameId: 'other-frame', observationId: OBSERVATION_ID, ref: 'e1' } })).rejects.toMatchObject({ code: 'BROWSER_TARGET_STALE' })
      expect(browserReadOptionsSchema.safeParse({ cursor: `${OBSERVATION_ID}:1`, selector: 'main' }).success).toBe(false)
      expect(browserReadOptionsSchema.safeParse({ selector: 'main', target: { documentRevision: 0, frameId: 'main-frame', observationId: OBSERVATION_ID, ref: 'e1' } }).success).toBe(false)
    }
    finally { reader.clear() }
  })
})
