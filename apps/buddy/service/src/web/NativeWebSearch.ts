import type { Api, AuthResult, Model, Models, Usage } from '@earendil-works/pi-ai'
import type { ProviderWebFetch } from '../../../shared/network/webTransport'
import type { WebSearchResponse } from './webSearchBackends'
import { calculateCost } from '@earendil-works/pi-ai'
import { WebError } from '../../../shared/network/webProtocol'
import { requireProviderSuccess } from '../../../shared/network/webTransport'
import { DeepSeekSearchCollector, deepSeekSearchPayload, isDeepSeekSearchModel } from './deepseekNativeSearch'
import { NativeSearchEvidence } from './nativeSearchEvidence'
import { NATIVE_SEARCH_PROMPT, piNativeSearch } from './piNativeSearch'

export interface NativeSearchModels extends Pick<Models, 'completeSimple'> {
  getAuth: (model: Model<Api>, options: { signal: AbortSignal }) => Promise<AuthResult | undefined>
}

type NativeFamily = 'openai' | 'google' | 'anthropic'
type RecordValue = Record<string, unknown>
const record = (value: unknown): RecordValue => value && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : {}
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : []
const string = (value: unknown): string => typeof value === 'string' ? value : ''

export function nativeSearchFamily(model?: Model<Api>): NativeFamily | 'deepseek' | null {
  if (!model)
    return null
  if (isDeepSeekSearchModel(model))
    return 'deepseek'
  if (['openai-responses', 'openai-codex-responses'].includes(model.api))
    return 'openai'
  if (model.api === 'google-generative-ai')
    return 'google'
  if (model.api === 'anthropic-messages')
    return 'anthropic'
  return null
}

export function buildNativeSearchRequest(model: Model<Api>, auth: AuthResult, query: string): { url: string, headers: Headers, body: object } {
  const family = nativeSearchFamily(model)
  if (!family || family === 'deepseek' || model.api === 'openai-codex-responses')
    throw new WebError('WEB_PROVIDER_UNAVAILABLE')
  const headers = new Headers(model.headers)
  for (const [key, value] of Object.entries(auth.auth.headers ?? {})) {
    if (value === null)
      headers.delete(key)
    else
      headers.set(key, value)
  }
  headers.set('content-type', 'application/json')
  headers.set('accept', 'text/event-stream')
  const base = (auth.auth.baseUrl || model.baseUrl).replace(/\/+$/, '')
  const key = auth.auth.apiKey
  const prompt = `${NATIVE_SEARCH_PROMPT}\n\nQuery:\n${query}`
  if (family === 'google') {
    if (key)
      headers.set('x-goog-api-key', key)
    return {
      url: `${base}/models/${encodeURIComponent(model.id)}:streamGenerateContent?alt=sse`,
      headers,
      body: { contents: [{ role: 'user', parts: [{ text: prompt }] }], tools: [{ google_search: {} }], generationConfig: { maxOutputTokens: 2048 } },
    }
  }
  if (family === 'anthropic') {
    if (key?.includes('sk-ant-oat'))
      throw new WebError('WEB_PROVIDER_UNAVAILABLE')
    if (key && !headers.has('authorization'))
      headers.set('x-api-key', key)
    headers.set('anthropic-version', '2023-06-01')
    return {
      url: `${base.endsWith('/v1') ? base : `${base}/v1`}/messages`,
      headers,
      body: { model: model.id, max_tokens: 2048, stream: true, messages: [{ role: 'user', content: prompt }], tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 3 }], tool_choice: { type: 'tool', name: 'web_search' } },
    }
  }
  if (key && !headers.has('authorization'))
    headers.set('authorization', `Bearer ${key}`)
  return {
    url: `${base}/responses`,
    headers,
    body: {
      model: model.id,
      store: false,
      stream: true,
      instructions: NATIVE_SEARCH_PROMPT,
      input: [{ role: 'user', content: [{ type: 'input_text', text: query }] }],
      tools: [{ type: 'web_search' }],
      tool_choice: 'required',
      include: ['web_search_call.action.sources'],
      max_output_tokens: 2048,
    },
  }
}

export class NativeSearchResultCollector {
  readonly #evidence = new NativeSearchEvidence()
  #googleChunks: { url: unknown, title: unknown }[] = []
  #executed = false
  #completed = false
  #summary = ''
  #inputTokens: number | undefined
  #outputTokens: number | undefined
  #cacheRead = 0
  #cacheWrite = 0
  #cacheWrite1h = 0
  #reasoning: number | undefined

  readonly family: NativeFamily

  constructor(family: NativeFamily) { this.family = family }

  accept(value: unknown): boolean {
    const event = record(value)
    const type = string(event.type)
    if (this.family === 'openai') {
      const usage = record(record(event.response).usage)
      this.#usage(usage.input_tokens, usage.output_tokens)
      this.#cacheRead = tokenCount(record(usage.input_tokens_details).cached_tokens) ?? this.#cacheRead
      this.#cacheWrite = tokenCount(record(usage.input_tokens_details).cache_write_tokens) ?? this.#cacheWrite
      this.#reasoning = tokenCount(record(usage.output_tokens_details).reasoning_tokens) ?? this.#reasoning
    }
    if (type === 'error' || type === 'response.failed' || type === 'response.incomplete' || event.error)
      throw new WebError('WEB_INVALID_RESPONSE')
    if (this.family === 'openai') {
      if (type === 'response.output_text.delta')
        this.#summary += string(event.delta)
      if (type === 'response.web_search_call.completed')
        this.#executed = true
      if (type === 'response.output_text.annotation.added')
        this.#openAiCitation(record(event.annotation))
      if (type === 'response.content_part.done')
        this.#openAiContent(record(event.part))
      if (type === 'response.output_item.done' || type === 'response.output_item.added')
        this.#openAiItem(record(event.item))
      if (type === 'response.completed' || type === 'response.done') {
        const response = record(event.response)
        if (response.status !== 'completed')
          throw new WebError('WEB_INVALID_RESPONSE')
        const readSummary = !this.#summary
        for (const item of list(response.output))
          this.#openAiItem(record(item), readSummary)
        this.#completed = true
      }
    }
    else if (this.family === 'anthropic') {
      const block = record(event.content_block)
      if (block.type === 'web_search_tool_result') {
        if (!Array.isArray(block.content))
          throw new WebError('WEB_INVALID_RESPONSE')
        this.#executed = true
        for (const item of block.content) {
          const source = record(item)
          if (source.type === 'web_search_tool_result_error')
            throw new WebError('WEB_INVALID_RESPONSE')
          if (source.type === 'web_search_result' || source.type === undefined)
            this.#evidence.add(source, 'candidate')
        }
      }
      if (block.type === 'text') {
        this.#summary += string(block.text)
        for (const citation of list(block.citations))
          this.#anthropicCitation(record(citation))
      }
      const delta = record(event.delta)
      if (delta.type === 'text_delta')
        this.#summary += string(delta.text)
      if (delta.type === 'citations_delta')
        this.#anthropicCitation(record(delta.citation))
      const usage = record(event.usage ?? record(event.message).usage)
      this.#usage(usage.input_tokens, usage.output_tokens)
      this.#cacheRead = tokenCount(usage.cache_read_input_tokens) ?? this.#cacheRead
      this.#cacheWrite = tokenCount(usage.cache_creation_input_tokens) ?? this.#cacheWrite
      this.#cacheWrite1h = tokenCount(record(usage.cache_creation).ephemeral_1h_input_tokens) ?? this.#cacheWrite1h
      this.#completed ||= type === 'message_stop'
    }
    else {
      const candidate = record(list(event.candidates)[0])
      for (const part of list(record(candidate.content).parts)) {
        if (!record(part).thought)
          this.#summary += string(record(part).text)
      }
      this.#googleGrounding(record(candidate.groundingMetadata))
      const usage = record(event.usageMetadata)
      this.#usage(usage.promptTokenCount, usage.candidatesTokenCount)
      this.#cacheRead = tokenCount(usage.cachedContentTokenCount) ?? this.#cacheRead
      this.#reasoning = tokenCount(usage.thoughtsTokenCount) ?? this.#reasoning
      this.#completed ||= candidate.finishReason === 'STOP'
    }
    if (this.#summary.length > 32 * 1024)
      throw new WebError('WEB_RESPONSE_TOO_LARGE')
    return this.#completed && this.family !== 'google'
  }

  result(): WebSearchResponse {
    if (!this.#completed)
      throw new WebError('WEB_INVALID_RESPONSE')
    if (!this.#executed)
      throw new WebError('WEB_NATIVE_SEARCH_NOT_USED')
    return {
      ...this.#evidence.result(),
      ...(this.#summary.trim() ? { generatedSummary: this.#summary.trim() } : {}),
      usage: { inputTokens: this.#inputTokens, outputTokens: this.#outputTokens, cost: null },
    }
  }

  modelUsage(model: Model<Api>): Usage | undefined {
    if (this.#inputTokens === undefined && this.#outputTokens === undefined)
      return undefined
    const input = this.family === 'anthropic' ? this.#inputTokens ?? 0 : Math.max(0, (this.#inputTokens ?? 0) - this.#cacheRead - this.#cacheWrite)
    const output = (this.#outputTokens ?? 0) + (this.family === 'google' ? this.#reasoning ?? 0 : 0)
    const usage: Usage = {
      input,
      output,
      cacheRead: this.#cacheRead,
      cacheWrite: this.#cacheWrite,
      ...(this.#cacheWrite1h ? { cacheWrite1h: this.#cacheWrite1h } : {}),
      ...(this.#reasoning !== undefined ? { reasoning: this.#reasoning } : {}),
      totalTokens: input + output + this.#cacheRead + this.#cacheWrite,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    }
    calculateCost(model, usage)
    return usage
  }

  #openAiItem(item: RecordValue, readSummary = false): void {
    if (item.type === 'web_search_call' && item.status === 'completed') {
      this.#executed = true
      for (const source of list(record(item.action).sources))
        this.#evidence.add(record(source), 'candidate')
    }
    if (item.type === 'message') {
      for (const content of list(item.content))
        this.#openAiContent(record(content), readSummary)
    }
  }

  #openAiContent(content: RecordValue, readSummary = false): void {
    if (content.type !== 'output_text')
      return
    if (readSummary)
      this.#summary += string(content.text)
    for (const annotation of list(content.annotations))
      this.#openAiCitation(record(annotation))
  }

  #openAiCitation(annotation: RecordValue): void {
    if (annotation.type === 'url_citation')
      this.#evidence.add(annotation, 'citation')
  }

  #anthropicCitation(citation: RecordValue): void {
    if (citation.type === 'web_search_result_location')
      this.#evidence.add({ url: citation.url, title: citation.title, snippet: citation.cited_text }, 'citation')
  }

  #googleGrounding(grounding: RecordValue): void {
    if (list(grounding.webSearchQueries).some(query => string(query).trim()))
      this.#executed = true
    if (Array.isArray(grounding.groundingChunks)) {
      this.#googleChunks = list(grounding.groundingChunks).map((chunk) => {
        const web = record(record(chunk).web)
        return { url: web.uri, title: web.title }
      })
      for (const source of this.#googleChunks)
        this.#evidence.add(source, 'candidate')
    }
    for (const support of list(grounding.groundingSupports)) {
      for (const index of list(record(support).groundingChunkIndices)) {
        if (typeof index === 'number' && Number.isInteger(index) && index >= 0 && index < this.#googleChunks.length)
          this.#evidence.add(this.#googleChunks[index], 'citation')
      }
    }
  }

  #usage(input: unknown, output: unknown): void {
    this.#inputTokens = tokenCount(input) ?? this.#inputTokens
    this.#outputTokens = tokenCount(output) ?? this.#outputTokens
  }
}

export async function nativeWebSearch(fetch: ProviderWebFetch, models: NativeSearchModels, model: Model<Api>, query: string, signal: AbortSignal, onUsage?: (usage: Usage) => void): Promise<WebSearchResponse> {
  const family = nativeSearchFamily(model)
  if (!family)
    throw new WebError('WEB_PROVIDER_UNAVAILABLE')
  if (family === 'deepseek')
    return piNativeSearch(fetch, models, model, query, signal, new DeepSeekSearchCollector(), deepSeekSearchPayload, onUsage)
  if (model.api === 'openai-codex-responses')
    return piNativeSearch(fetch, models, model, query, signal, new NativeSearchResultCollector('openai'), codexSearchPayload, onUsage)
  const auth = await models.getAuth(model, { signal })
  if (!auth)
    throw new WebError('WEB_PROVIDER_UNAVAILABLE')
  const request = buildNativeSearchRequest(model, auth, query)
  const response = await fetch(request.url, { method: 'POST', headers: request.headers, body: JSON.stringify(request.body), signal })
  await requireProviderSuccess(response)
  if (!response.body || !response.headers.get('content-type')?.includes('text/event-stream')) {
    await response.body?.cancel()
    throw new WebError('WEB_INVALID_RESPONSE')
  }
  const collector = new NativeSearchResultCollector(family)
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let bytes = 0
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done)
        break
      bytes += chunk.value.byteLength
      if (bytes > 4 * 1024 * 1024)
        throw new WebError('WEB_RESPONSE_TOO_LARGE')
      buffer += decoder.decode(chunk.value, { stream: true })
      while (true) {
        const match = /\r?\n\r?\n/.exec(buffer)
        if (!match)
          break
        const frame = buffer.slice(0, match.index)
        buffer = buffer.slice(match.index + match[0].length)
        const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')
        if (!data || data === '[DONE]')
          continue
        let event: unknown
        try {
          event = JSON.parse(data) as unknown
        }
        catch { throw new WebError('WEB_INVALID_RESPONSE') }
        if (collector.accept(event))
          return collector.result()
      }
    }
    return collector.result()
  }
  finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
    const usage = collector.modelUsage(model)
    if (usage)
      onUsage?.(usage)
  }
}

function codexSearchPayload(payload: unknown): unknown {
  const body = record(payload)
  return { ...body, tools: [{ type: 'web_search' }], tool_choice: 'required', include: [...new Set([...list(body.include), 'web_search_call.action.sources'])] }
}

function tokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}
