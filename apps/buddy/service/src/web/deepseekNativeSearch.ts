import type { Api, Model, Usage } from '@earendil-works/pi-ai'
import type { WebErrorCode } from '../../../shared/network/webProtocol'
import type { WebSearchResponse } from './webSearchBackends'
import { calculateCost } from '@earendil-works/pi-ai'
import { WebError } from '../../../shared/network/webProtocol'
import { readOpenAiUsage } from '../providers/providerUsage'
import { NativeSearchEvidence } from './nativeSearchEvidence'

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
  readonly #evidence = new NativeSearchEvidence()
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
      if (Array.isArray(delta?.annotations)) {
        for (const value of delta.annotations) {
          const annotation = record(value)
          if (annotation?.type === 'url_citation')
            this.#evidence.add(record(annotation.url_citation), 'citation')
        }
      }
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
    for (const value of call.sources)
      this.#evidence.add(record(value), 'candidate')
  }

  result(): WebSearchResponse {
    if (this.#error || !this.#stopped)
      throw new WebError(this.#error ?? 'WEB_INVALID_RESPONSE')
    if (!this.#executed)
      throw new WebError('WEB_NATIVE_SEARCH_NOT_USED')
    const generatedSummary = this.#summary.trim()
    return {
      ...this.#evidence.result(),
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
