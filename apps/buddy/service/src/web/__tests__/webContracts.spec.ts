import type { Api, Model } from '@earendil-works/pi-ai'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { describe, expect, it, vi } from 'vitest'
import { publicWebUrl } from '../../../../platform/network/publicWebTransport'
import { buildNativeSearchRequest, NativeSearchResultCollector } from '../NativeWebSearch'
import { createWebExtension } from '../webExtension'

describe('public web boundaries', () => {
  it('blocks non-public URLs', () => {
    for (const url of ['http://127.0.0.1', 'http://2130706433', 'http://[::ffff:127.0.0.1]', 'http://[::1]', 'https://[fc00::1]/', 'http://10.1.2.3', 'http://198.18.1.2', 'http://metadata.google.internal', 'https://metadata.oraclecloud.com/', 'file:///etc/passwd', 'https://user:secret@example.com', 'https://example.com:3000']) {
      expect(() => publicWebUrl(url)).toThrow('WEB_URL_BLOCKED')
    }
  })
})

describe('native search proof', () => {
  it('does not accept linked generated text as proof of searching', () => {
    const collector = new NativeSearchResultCollector('openai')
    collector.accept({ type: 'response.completed', response: { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', annotations: [{ type: 'url_citation', title: 'Example', url: 'https://example.com' }] }] }] } })
    expect(() => collector.result()).toThrow('WEB_NATIVE_SEARCH_NOT_USED')
  })
  it('rejects a severed stream after the search has started', () => {
    const collector = new NativeSearchResultCollector('openai')
    collector.accept({ type: 'response.output_item.done', item: { type: 'web_search_call', status: 'completed', action: { sources: [{ url: 'https://example.com' }] } } })
    expect(() => collector.result()).toThrow('WEB_INVALID_RESPONSE')
  })
  it('sends only the supplied query and reuses resolved account authentication', () => {
    const model = { api: 'openai-codex-responses', provider: 'openai-codex', id: 'test-model', baseUrl: 'https://chatgpt.com/backend-api' } as Model<Api>
    const request = buildNativeSearchRequest(model, { auth: { apiKey: 'redacted-test-token', headers: { 'chatgpt-account-id': 'test-account' } } }, 'Only this query')
    expect(request.url).toBe('https://chatgpt.com/backend-api/codex/responses')
    expect(request.headers.get('chatgpt-account-id')).toBe('test-account')
    expect(request.body).toMatchObject({ store: false, tool_choice: 'required', tools: [{ type: 'web_search' }], input: [{ role: 'user', content: [{ type: 'input_text', text: expect.stringContaining('Only this query') }] }] })
    expect(Object.keys(request.body)).not.toContain('conversation')
  })

  it('allows multi-word search queries without pattern:\\S and rejects whitespace-only queries', async () => {
    const search = vi.fn(async ({ query }: { query: string }) => ({ ok: true as const, query, provider: 'bing', sources: [], attempts: [], availableProviders: ['bing'] }))
    let searchTool: ToolDefinition | undefined
    createWebExtension({
      conversationId: 'conversation-1',
      service: { fetch: vi.fn(), search },
    }).factory({
      on() {},
      registerTool(tool: ToolDefinition) {
        if (tool.name === 'lexora_web_search')
          searchTool = tool
      },
    } as never)
    expect((searchTool!.parameters as { properties: { query: { pattern?: string } } }).properties.query.pattern).toBeUndefined()
    await expect(searchTool!.execute('call-1', { query: '   ' }, undefined, undefined, {} as never)).rejects.toThrow('Invalid web search parameters')
    expect(search).not.toHaveBeenCalled()
    await searchTool!.execute('call-2', { query: 'lexora release notes' }, undefined, undefined, {} as never)
    expect(search).toHaveBeenCalledWith(expect.objectContaining({ query: 'lexora release notes' }))
  })
})
