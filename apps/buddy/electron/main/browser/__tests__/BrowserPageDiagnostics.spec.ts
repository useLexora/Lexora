import { afterEach, describe, expect, it, vi } from 'vitest'
import { BrowserDebugger } from '../BrowserDebugger'
import { BrowserPageDiagnostics } from '../BrowserPageDiagnostics'

const request = {
  id: 7,
  method: 'POST',
  resourceType: 'xhr',
  url: 'https://user:fixture-pass@example.test/orders?query=fixture-query#fixture-fragment',
  uploadData: [{ bytes: 'fixture-body' }],
}

const connection = new BrowserDebugger({
  attach() {},
  detach() {},
  isAttached: () => true,
  async sendCommand() { throw new Error('Network summaries must not fetch results') },
})

afterEach(() => vi.useRealTimers())

describe('network response boundaries', () => {
  it('uses completion order, not wall time, and searches only sanitized metadata', async () => {
    vi.useFakeTimers()
    const diagnostics = new BrowserPageDiagnostics()
    diagnostics.setRecording(true)
    diagnostics.startRequest(request)
    diagnostics.finishRequest(request.id, 'completed', { status: 204 })
    diagnostics.startRequest(request)
    const cursor = diagnostics.responseCursor
    expect(diagnostics.hasResponse('orders', cursor)).toBe(false)
    const result = { status: 202, responseHeaders: { authorization: 'fixture-token' }, body: 'fixture-response' }
    diagnostics.finishRequest(request.id, 'completed', result)
    for (const pattern of ['ORDERS', 'post', '202', 'xhr'])
      expect(diagnostics.hasResponse(pattern, cursor)).toBe(true)
    for (const pattern of ['204', 'fixture', 'query', 'fragment', 'body', 'authorization', '   '])
      expect(diagnostics.hasResponse(pattern, cursor)).toBe(false)
    const snapshot = await diagnostics.capture('network', undefined, connection)
    expect(JSON.stringify(snapshot)).not.toContain('fixture')
    expect(snapshot.items).toMatchObject([{ url: 'https://example.test/orders', status: 202 }, { status: 204 }])
  })

  it('cannot match redirects, failures, non-HTTP resources, old documents or a paused recording', async () => {
    const diagnostics = new BrowserPageDiagnostics()
    diagnostics.setRecording(true)
    const cursor = diagnostics.responseCursor
    diagnostics.startRequest(request)
    diagnostics.finishRequest(request.id, 'redirected', { status: 302 })
    diagnostics.startRequest(request)
    diagnostics.finishRequest(request.id, 'failed', { error: 'net::ERR_FAILED?fixture-secret' })
    diagnostics.startRequest({ ...request, url: 'file:///fixture-secret' })
    diagnostics.finishRequest(request.id, 'completed', { status: 200 })
    expect(diagnostics.hasResponse('post', cursor)).toBe(false)
    expect(JSON.stringify(await diagnostics.capture('network', undefined, connection))).not.toContain('fixture')
    diagnostics.startRequest(request)
    diagnostics.reset()
    const current = diagnostics.responseCursor
    diagnostics.finishRequest(request.id, 'completed', { status: 200 })
    expect(diagnostics.hasResponse('orders', current)).toBe(false)
    diagnostics.startRequest(request)
    diagnostics.finishRequest(request.id, 'completed', { status: 404 })
    expect(diagnostics.hasResponse('orders', cursor)).toBe(false)
    expect(diagnostics.hasResponse('orders', current)).toBe(true)
    diagnostics.setRecording(false)
    expect(diagnostics.hasResponse('orders', current)).toBe(false)
    diagnostics.setRecording(true)
    expect(diagnostics.hasResponse('orders', current)).toBe(false)
  })
})
