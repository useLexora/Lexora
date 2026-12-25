import type { AnyModel } from '../agent/contracts/ai'
import { z } from 'zod'

const base = z.looseObject({
  id: z.string().trim().min(1),
  name: z.string(),
  input: z.array(z.unknown()),
  cost: z.record(z.string(), z.unknown()),
})
const decision = base.extend({ contextWindow: z.number() })
const chat = decision.extend({ reasoning: z.boolean(), maxTokens: z.number() })
const image = base.extend({ output: z.array(z.unknown()).refine(values => values.includes('image')) })
const config = z.object({
  baseUrl: z.url({ protocol: /^https$/ }),
  models: z.array(z.unknown()),
  decision: z.array(z.unknown()).catch([]),
  images: z.array(z.unknown()).catch([]),
})
const modality = (value: unknown) => value === 'text' || value === 'image'

export function radiusModels(value: unknown) {
  const { baseUrl, models, decision: classifiers, images } = config.parse(value)
  const result: AnyModel[] = []
  const distinct = new Set<string>()
  const add = (raw: unknown, schema: typeof base | typeof chat | typeof image | typeof decision, api: string, type?: string) => {
    const row = schema.safeParse(raw)
    if (!row.success)
      return
    const id = `${api}:${row.data.id}`
    if (distinct.has(id))
      throw new Error('Duplicate Radius model')
    distinct.add(id)
    const model: Record<string, unknown> = { ...row.data, api, provider: 'radius', baseUrl }
    if (type)
      model.type = type
    else
      delete model.type
    if (type === 'image' && Array.isArray(model.output)) {
      model.output = model.output.filter(modality)
      model.input = row.data.input.filter(modality)
    }
    result.push(model as unknown as AnyModel)
  }
  for (const row of models)
    add(row, chat, 'pi-messages')
  for (const row of classifiers)
    add(row, decision, 'pi-decision', 'classifier')
  for (const row of images)
    add(row, image, 'pi-image', 'image')
  return result
}

export async function fetchRadiusModels(key: string | undefined, signal: AbortSignal) {
  const headers = new Headers({ Accept: 'application/json' })
  if (key)
    headers.set('Authorization', `Bearer ${key}`)
  const response = await fetch('https://radius.pi.dev/v1/config', {
    headers,
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  })
  if (!response.ok)
    throw new Error(`Radius model catalog request failed (HTTP ${response.status})`)
  return radiusModels(await response.json())
}
