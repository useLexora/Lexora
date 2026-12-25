import type { AnyModel, Api, Credential, Model, ModelCost, ModelsStoreEntry, Provider, RefreshModelsContext } from '../agent/contracts/ai'
import type { Preset } from './nativeCatalog'
import { randomUUID } from 'node:crypto'
import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { z } from 'zod'
import { builtinModels, builtinPresets, isChatModel } from './nativeCatalog'
import { nativeChat, streamNative } from './nativeChatProvider'
import { presetAuth } from './nativeCredentials'
import { fetchRadiusModels, radiusModels } from './radiusCatalog'

const writes = new Map<string, Promise<void>>()

// Preserve the existing cache format. Only public models enter this file.
// Concurrent account refreshes publish after the atomic rename.
export class ModelStore {
  readonly #path?: string

  constructor(path?: string) {
    this.#path = path
  }

  async #load(): Promise<Record<string, ModelsStoreEntry>> {
    if (!this.#path)
      return {}
    try {
      const parsed = JSON.parse((await readFile(this.#path, 'utf8')).replace(/^\uFEFF/, ''))
      if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object')
        throw new Error('Invalid model store')
      return parsed
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        return {}
      throw error
    }
  }

  async read(id: string) {
    const cache = await this.#load()
    const data = Object.hasOwn(cache, id) ? cache[id] : undefined
    if (data && !Array.isArray(data.models))
      throw new Error('Invalid provider model cache')
    return data
  }

  async save(id: string, data: ModelsStoreEntry | null) {
    const path = this.#path
    if (!path)
      return
    const previous = writes.get(path) ?? Promise.resolve()
    const next = previous.catch(() => {}).then(async () => {
      const cache = await this.#load()
      if (data)
        Object.defineProperty(cache, id, { value: data, enumerable: true, configurable: true })
      else
        delete cache[id]
      const temp = `${path}.${randomUUID()}.tmp`
      try {
        await writeFile(temp, JSON.stringify(cache), { mode: 0o600, flag: 'wx', flush: true })
        await rename(temp, path)
      }
      finally {
        await rm(temp, { force: true })
      }
    })
    writes.set(path, next)
    try {
      await next
    }
    finally {
      if (writes.get(path) === next)
        writes.delete(path)
    }
  }
}

const accountModel = z.object({
  id: z.string(),
  context_length: z.number().nonnegative().nullish(),
  top_provider: z.object({ context_length: z.number().nullish(), max_completion_tokens: z.number().nullish() }).nullish(),
  pricing: z.record(z.string(), z.unknown()).nullish(),
})

function accountCost(pricing: Record<string, unknown>): ModelCost {
  const rates = (values: Record<string, unknown>, defaults?: ModelCost) => {
    const parse = (key: string, fallback = 0) => {
      const value = Number.parseFloat(String(values[key]))
      return Number.isFinite(value) && value >= 0 ? Number((value * 1e6).toFixed(6)) : fallback
    }
    return {
      input: parse('prompt', defaults?.input),
      output: parse('completion', defaults?.output),
      cacheRead: parse('input_cache_read', defaults?.cacheRead),
      cacheWrite: parse('input_cache_write', defaults?.cacheWrite),
    }
  }
  const base = rates(pricing)
  const tiers = Array.isArray(pricing.overrides)
    ? pricing.overrides.flatMap((entry) => {
        if (typeof entry?.min_prompt_tokens !== 'number' || ['utc_start', 'utc_end', 'utc_days'].some(key => key in entry))
          return []
        return [{ ...rates(entry, base), inputTokensAbove: entry.min_prompt_tokens }]
      })
    : []
  return tiers.length ? { ...base, tiers } : base
}

async function personalize(models: AnyModel[], context: RefreshModelsContext) {
  const key = context.credential?.type === 'oauth' ? context.credential.access : context.credential?.key
  if (!key)
    return models
  const baseUrl = (context.baseUrl ?? 'https://openrouter.ai/api/v1').replace(/\/+$/, '')
  const response = await fetch(`${baseUrl}/models/user`, {
    redirect: 'error',
    headers: { Accept: 'application/json', Authorization: `Bearer ${key}` },
    signal: AbortSignal.any([context.signal, AbortSignal.timeout(15_000)]),
  })
  if ([401, 403, 404].includes(response.status))
    return models
  if (!response.ok)
    throw new Error(`OpenRouter model list request failed: ${response.status}`)
  const { data } = z.object({ data: z.array(z.unknown()) }).parse(await response.json())
  const allowed = new Map<string, z.infer<typeof accountModel>>()
  for (const item of data) {
    const entry = accountModel.safeParse(item)
    if (entry.success)
      allowed.set(entry.data.id, entry.data)
  }
  return models.flatMap<AnyModel>((model) => {
    if (!isChatModel(model))
      return [model]
    const row = allowed.get(model.id)
    if (!row)
      return []
    return [{
      ...model,
      contextWindow: row.top_provider?.context_length || row.context_length || model.contextWindow,
      maxTokens: row.top_provider?.max_completion_tokens || model.maxTokens,
      cost: row.pricing ? accountCost(row.pricing) : model.cost,
    }]
  })
}

function merge(baseline: readonly AnyModel[], overlay: readonly AnyModel[]) {
  const rows = new Map<string, AnyModel>()
  for (const model of [...baseline, ...overlay])
    rows.set(`${model.type ?? 'chat'}:${model.id}`, model)
  return [...rows.values()]
}

async function discover(preset: Preset, baseline: readonly AnyModel[], context: RefreshModelsContext): Promise<ModelsStoreEntry> {
  const { id } = preset
  const { signal, stored } = context
  if (id === 'radius') {
    const key = context.credential?.type === 'oauth' ? context.credential.access : context.credential?.key
    return { models: await fetchRadiusModels(key, signal), checkedAt: Date.now() }
  }
  const url = new URL(`https://pi.dev/api/models/providers/${encodeURIComponent(id)}`)
  url.searchParams.set('types', 'chat,image,classifier')
  const headers = new Headers({ 'Accept': 'application/json', 'User-Agent': 'pi/1.10.0' })
  if (id !== 'openrouter' && stored?.etag && stored.models.length)
    headers.set('if-none-match', stored.etag)
  const response = await fetch(url, { headers, signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]) })
  const checkedAt = Date.now()
  if (response.status === 304 && stored)
    return { ...stored, checkedAt }
  const lastModified = Date.parse(response.headers.get('last-modified') ?? '') || 0
  let models: AnyModel[] = []
  if (response.ok) {
    const body = await response.json()
    if (!body || typeof body !== 'object')
      throw new Error('Invalid provider catalog')
    const rows = Array.isArray(body) ? body : ('models' in body && Array.isArray(body.models)) ? body.models : Object.values(body)
    models = rows.filter((row: AnyModel) => typeof row?.id === 'string' && row.id.trim() && (!row.type || ['chat', 'image', 'classifier'].includes(row.type)))
      .map((row: AnyModel) => {
        if (Object.keys(row.headers ?? {}).some(name => /authorization|token|api.key|cookie/i.test(name)) || 'apiKey' in row || 'credential' in row)
          throw new Error('Unexpected credential in model catalog')
        return { ...row, provider: id }
      })
  }
  else if (![404, 501].includes(response.status)) {
    throw new Error(`Model catalog request failed: ${response.status}`)
  }
  if (id === 'openrouter') {
    const list = merge(baseline, lastModified > preset.generatedAt ? models : [])
    return { models: await personalize(list, context), checkedAt }
  }
  return { checkedAt, lastModified, models, etag: response.headers.get('etag') ?? undefined }
}

function eligible(id: string, models: readonly Model<Api>[], credential?: Credential) {
  const available = credential?.type === 'oauth' && id === 'github-copilot' && credential.availableModelIds
  if (!Array.isArray(available) || !available.every(value => typeof value === 'string'))
    return models
  const ids = new Set(available)
  return models.filter(model => ids.has(model.id))
}

export const supportsChat = Symbol('supportsChat')

export function createBuiltin(id: string): Provider | undefined {
  const preset = builtinPresets().get(id)
  if (!preset)
    return
  let baseline: readonly AnyModel[] | undefined
  let current: readonly AnyModel[] | undefined
  const original = () => baseline ??= builtinModels(id)
  const all = () => current ?? original()
  const personalized = id === 'openrouter' || id === 'radius'
  const capture = (entry: ModelsStoreEntry): readonly AnyModel[] => {
    const rows = entry.models.filter(model => model.provider === id)
    if (id === 'openrouter') {
      if (!rows.length)
        return original()
      if (!rows.some(row => row.api === 'openrouter-chat-images'))
        return rows.map(row => row.type === 'image' && row.api === 'openrouter-images' ? { ...row, api: 'openrouter-chat-images' } : row)
    }
    return personalized ? rows : merge(original(), (entry.lastModified ?? 0) > preset.generatedAt ? rows : [])
  }
  const provider: Provider & { [supportsChat]: boolean, [nativeChat]: boolean } = {
    [nativeChat]: true,
    [supportsChat]: preset.chat,
    id,
    name: preset.name,
    baseUrl: preset.baseUrl,
    headers: preset.headers,
    auth: presetAuth(preset),
    getModels: () => all().filter(isChatModel),
    getAllModels: all,
    filterModels: id === 'github-copilot' ? (rows, credential) => eligible(id, rows, credential) : undefined,
    stream: streamNative,
    streamSimple: streamNative,
    async refreshModels(context) {
      const { stored, force, allowNetwork, signal } = context
      if (stored && !await context.publish({
        update: () => {
          current = capture(stored)
        },
      })) {
        return
      }
      if (!stored && id === 'radius' && context.credential?.type === 'oauth' && context.credential.gatewayConfig) {
        const models = radiusModels(context.credential.gatewayConfig).filter(isChatModel)
        if (models.length && !await context.publish({
          persist: { models, checkedAt: Date.now() },
          update: () => {
            current = models
          },
        })) {
          return
        }
      }
      if (!allowNetwork || signal.aborted)
        return
      if (!personalized && !force && stored?.checkedAt && stored.lastModified !== undefined && Date.now() - stored.checkedAt < 14_400_000)
        return
      const entry = await discover(preset, original(), context)
      signal.throwIfAborted()
      await context.publish({
        persist: entry,
        update: () => {
          current = capture(entry)
        },
      })
    },
  }
  return provider
}
