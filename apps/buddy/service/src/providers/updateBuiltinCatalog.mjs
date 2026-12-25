// Maintenance only. Export public, non-executable provider data from the
// pinned development dependency. License: native/pi-ai/LICENSE.pi.
import { writeFileSync } from 'node:fs'
import { builtinProviders, getBuiltinModelDataGeneratedAt } from '@earendil-works/pi-ai/providers/all'

// Keep each catalog record on one line. Only fold whitespace inserted by
// JSON.stringify. Embedded newlines in string values are already escaped.
function formatRecord(record) {
  return JSON.stringify(record, null, 2)
    .replace(/\[\n +/g, '[')
    .replace(/\n +\]/g, ']')
    .replace(/\n */g, ' ')
}

const providers = builtinProviders().map((provider) => {
  const models = provider.getAllModels?.() ?? provider.getModels()
  const { apiKey, oauth } = provider.auth
  for (const model of models) {
    if (model.provider !== provider.id || !model.id)
      throw new Error(`Invalid model in ${provider.id}`)
    for (const key of Object.keys(model.headers ?? {})) {
      if (/authorization|token|api.key|cookie/i.test(key))
        throw new Error(`Non-public model header in ${provider.id}`)
    }
  }
  const descriptor = {
    id: provider.id,
    name: provider.name,
    baseUrl: provider.baseUrl,
    headers: provider.headers,
    apiKey: apiKey?.name,
    oauth: oauth && { name: oauth.name, isSubscription: oauth.isSubscription },
    chat: provider.getModels().length > 0,
    generatedAt: getBuiltinModelDataGeneratedAt(),
  }
  const records = models.map(model => `      ${formatRecord(model)}`)
  const list = records.length ? `[\n${records.join(',\n')}\n    ]` : '[]'
  return `  {
    "descriptor": ${formatRecord(descriptor)},
    "models": ${list}
  }`
})

const catalog = new URL('../../../native/pi-ai/data/providers.json', import.meta.url)
writeFileSync(catalog, `[\n${providers.join(',\n')}\n]\n`)
