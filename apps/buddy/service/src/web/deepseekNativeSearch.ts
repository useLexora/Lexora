import type { WebErrorCode } from '../../../shared/network/webProtocol'
import type { Api, Model, Usage } from '../agent/contracts/ai'
import type { WebSearchResponse, WebSearchSource } from './webSearchBackends'
import { WebError } from '../../../shared/network/webProtocol'
import { calculateCost } from '../agent/native/messages'
import { readOpenAiUsage } from '../providers/providerUsage'
import { searchSourceUrl } from './webSearchBackends'

const SEARCH_TOOL = 'deepseek_web_search'
const BASE_URLS = new Set(['https://api.deepseek.com', 'https://api.deepseek.com/', 'https://api.deepseek.com/v1', 'https://api.deepseek.com/v1/'])
const SUMMARY_LIMIT = 32 * 1024

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

export function isDeepSeekSearchModel(model: Model<Api>): boolean {
  return model.api === 'openai-completions' && model.id === 'deepseek-flash' && BASE_URLS.has(model.baseUrl)
}

export function deepSeekSearchPayload(payload: unknown): Record<string, unknown> {
  const body = record(payload)
  if (!body)
    throw new WebError('WEB_INVALID_RESPONSE')
  const { tool_choice, web_search_options, reasoning_effort, ...params } = body
  return {
    ...params,
    tools: [{ type: SEARCH_TOOL }],
    thinking: { type: 'disabled' },
    stream_options: { ...record(body.stream_options), include_usage: true },
  }
}

export class DeepSeekSearchCollector {
  readonly #sources = new Map<string, WebSearchSource>()
  #executed = false
  #stopped = false
  #error?: WebErrorCode
  #summary = ''
  #usage: ReturnType<typeof readOpenAiUsage>

  accept(event: unknown): void {
    const chunk = record(event)
    if (!chunk)
      return
    const usage = readOpenAiUsage(chunk)
    if (usage?.promptTokens !== undefined || usage?.completionTokens !== undefined)
      this.#usage = usage
    if (chunk.type === 'error' || chunk.error) {
      this.#error = 'WEB_INVALID_RESPONSE'
      return
    }
    const choice = Array.isArray(chunk.choices) ? record(chunk.choices[0]) : undefined
    if (this.#error || !choice || (choice.index !== undefined && choice.index !== 0))
      return
    if (this.#stopped || (choice.finish_reason != null && choice.finish_reason !== 'stop')) {
      this.#error = 'WEB_INVALID_RESPONSE'
      return
    }
    const delta = record(choice.delta)
    if (typeof delta?.content === 'string') {
      if (this.#summary.length + delta.content.length > SUMMARY_LIMIT) {
        this.#error = 'WEB_RESPONSE_TOO_LARGE'
        return
      }
      this.#summary += delta.content
    }
    const progress = record(choice.server_tool_event)
    if (progress?.type === 'call_completed')
      this.#searchCall(progress.call)
    if (choice.finish_reason === 'stop') {
      this.#stopped = true
      if (Array.isArray(delta?.server_tool_calls)) {
        for (const step of delta.server_tool_calls) {
          const calls = record(step)?.calls
          if (Array.isArray(calls)) {
            for (const call of calls)
              this.#searchCall(call)
          }
        }
      }
    }
  }

  #searchCall(value: unknown): void {
    const call = record(value)
    if (call?.type !== SEARCH_TOOL || call.status !== 'completed' || record(call.action)?.type !== 'search')
      return
    this.#executed = true
    if (!Array.isArray(call.sources))
      return
    for (const value of call.sources) {
      if (this.#sources.size === 12)
        break
      const source = record(value)
      const url = typeof source?.url === 'string' ? searchSourceUrl(source.url) : null
      if (!url || this.#sources.has(url))
        continue
      const title = typeof source?.title === 'string' ? source.title.trim().slice(0, 300) : ''
      const snippet = typeof source?.snippet === 'string' ? source.snippet.trim().slice(0, 1500) : ''
      this.#sources.set(url, { url, title: title || new URL(url).hostname, ...(snippet ? { snippet } : {}) })
    }
  }

  result(): WebSearchResponse {
    if (this.#error || !this.#stopped)
      throw new WebError(this.#error ?? 'WEB_INVALID_RESPONSE')
    if (!this.#executed)
      throw new WebError('WEB_NATIVE_SEARCH_NOT_USED')
    if (!this.#sources.size)
      throw new WebError('WEB_EMPTY_CONTENT')
    const generatedSummary = this.#summary.trim()
    return {
      sources: [...this.#sources.values()],
      ...(generatedSummary ? { generatedSummary } : {}),
      ...(this.#usage ? { usage: { inputTokens: this.#usage.promptTokens, outputTokens: this.#usage.completionTokens, cost: null } } : {}),
    }
  }

  modelUsage(model: Model<Api>): Usage | undefined {
    const { promptTokens, completionTokens, cacheReadTokens = 0, cacheWriteTokens = 0, reasoningTokens } = this.#usage ?? {}
    if (promptTokens === undefined || completionTokens === undefined || cacheReadTokens + cacheWriteTokens > promptTokens)
      return undefined
    const usage: Usage = {
      input: promptTokens - cacheReadTokens - cacheWriteTokens,
      output: completionTokens,
      cacheRead: cacheReadTokens,
      cacheWrite: cacheWriteTokens,
      ...(reasoningTokens !== undefined ? { reasoning: reasoningTokens } : {}),
      totalTokens: promptTokens + completionTokens,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    }
    calculateCost(model, usage)
    return usage
  }
}
