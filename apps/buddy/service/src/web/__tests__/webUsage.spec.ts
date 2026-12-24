import type { Api, JsonValue, Model } from '@earendil-works/pi-ai'
import type { AgentSessionEvent, ToolDefinition, UsageRecord } from '@earendil-works/pi-coding-agent'
import type { TSchema } from 'typebox'
import { describe, expect, it } from 'vitest'
import { DEFAULT_WEB_SETTINGS } from '../../../../shared/network/webProtocol'
import { PiEventBridge } from '../../agent/events/PiEventBridge'
import { BuddyDataPaths } from '../../storage/BuddyDataPaths'
import { UsageService } from '../../usage/UsageService'
import { NativeSearchResultCollector } from '../NativeWebSearch'
import { WebCapabilityService } from '../WebCapabilityService'
import { createWebExtension } from '../webExtension'

const model = { api: 'openai-responses', provider: 'fixture', id: 'fixture', baseUrl: 'https://example.com', cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 1 } } as Model<Api>

describe('native search usage projection', () => {
  it.each(['sources', 'incomplete'] as const)('projects confirmed tokens even when native search returns %s', async (mode) => {
    const settings = structuredClone(DEFAULT_WEB_SETTINGS)
    settings.searchModel = { providerId: model.provider, modelId: model.id }
    const service = new WebCapabilityService({
      resolveSearchModel: async () => model,
      paths: new BuddyDataPaths('/tmp/buddy-web-usage-fixture'),
      models: {
        getAuth: async () => ({ auth: { apiKey: 'fixture-only-key' } }),
        completeSimple: async () => { throw new Error('Unexpected Codex request') },
      },
      settings: { get: () => settings, getTavilyKey: async () => null },
      host: {
        authorize: async () => {},
        render: async () => ({ ok: false, code: 'WEB_RENDER_REQUIRED' }),
        get: async url => ({ url, status: 200, headers: new Headers({ 'content-type': 'text/html' }), bytes: new TextEncoder().encode('<html><body><ol id="b_results"><li class="b_algo"><h2><a href="https://example.com/fallback">Fallback source</a></h2></li></ol></body></html>') }),
        providerFetch: async () => new Response(`data: ${JSON.stringify({ type: mode === 'incomplete' ? 'response.incomplete' : 'response.completed', response: {
          status: mode === 'incomplete' ? 'incomplete' : 'completed',
          output: [{ type: 'web_search_call', status: 'completed', action: { sources: mode === 'sources' ? [{ url: 'https://example.com/source' }] : [] } }],
          usage: { input_tokens: 12, output_tokens: 8, input_tokens_details: { cached_tokens: 2 }, output_tokens_details: { reasoning_tokens: 3 } },
        } })}\n\n`, { headers: { 'content-type': 'text/event-stream' } }),
      },
    })
    const tools: ToolDefinition<TSchema, JsonValue>[] = []
    const events: unknown[] = []
    const usageService = new UsageService({
      repository: { recordInvocation: () => false, findBySource: () => null, listRecent: () => [], listForRun: () => [], listForConversation: () => [], summarizeForRuns: () => new Map(), summarize: () => { throw new Error('Unused') } },
      eventLog: { append: async (event) => {
        events.push(event)
        return event as never
      } },
    })
    const timestamp = () => '2026-09-05T00:00:00.000Z'
    let publish: (event: AgentSessionEvent) => void
    let sequence = 0
    const channel = new PiEventBridge({
      usage: usageService,
      eventLog: { append: async () => { throw new Error('Unexpected event') }, appendBatch: async () => [] },
    }).createTurn({
      canonicalRoot: '/workspace',
      runId: 'run-1',
      model: 'chat',
      provider: 'chat-backend',
      timestamp,
      session: { subscribe(listener) {
        publish = listener
        return () => {}
      } },
    })
    const unsubscribe = channel.subscribe()
    await createWebExtension({ service, conversationId: 'fixture' }).factory({
      registerTool: (tool: ToolDefinition<TSchema, JsonValue>) => tools.push(tool),
      on: () => {},
      appendUsage: (entry: UsageRecord) => publish({ type: 'entry_appended', entry: { ...entry, type: 'usage', timestamp: timestamp(), id: `entry-${++sequence}`, parentId: null } }),
    } as never)
    const result = await tools[0]!.execute('search-1', { queries: ['first', 'second'] }, new AbortController().signal, undefined, { model: { ...model, id: 'chat', provider: 'chat-backend' } } as never)
    await channel.flush()
    const provider = mode === 'sources' ? 'fixture-native' : 'bing'
    expect(result.details).toMatchObject({ ok: true, results: [{ provider }, { provider }] })
    expect(result.usage).toBeUndefined()
    expect(events).toHaveLength(2)
    for (const [index, event] of events.entries()) {
      expect(event).toMatchObject({ type: 'usage.recorded', payload: {
        sourceEntryId: `entry-${index + 1}`,
        purpose: 'tool',
        provider: 'fixture',
        model: 'fixture',
        inputTokens: 10,
        outputTokens: 8,
        cacheReadTokens: 2,
        reasoningTokens: 3,
        totalTokens: 20,
        totalCost: expect.closeTo(0.000027, 9),
      } })
    }
    unsubscribe()
    usageService.dispose()
    await service.dispose()
  })

  it('preserves Anthropic cache usage across partial usage events', () => {
    const collector = new NativeSearchResultCollector('anthropic')
    expect(collector.modelUsage(model)).toBeUndefined()
    collector.accept({ type: 'message_start', message: { usage: { input_tokens: 12, output_tokens: 1, cache_read_input_tokens: 20, cache_creation_input_tokens: 10, cache_creation: { ephemeral_1h_input_tokens: 4 } } } })
    collector.accept({ type: 'message_delta', usage: { output_tokens: 8 } })
    expect(collector.modelUsage(model)).toMatchObject({ input: 12, output: 8, cacheRead: 20, cacheWrite: 10, cacheWrite1h: 4, totalTokens: 50 })
    expect(collector.modelUsage(model)?.cost.total).toBeCloseTo(0.000052)
  })
})
