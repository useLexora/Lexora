import type { Static } from 'typebox'
import { Type } from 'typebox'
import { Check } from 'typebox/value'

const provider = Type.Optional(Type.String({ minLength: 1, maxLength: 256, description: 'Default auto uses configured priority. Only specify a provider id from availableProviders to require that backend; explicit calls never switch.' }))
const query = Type.String({ minLength: 1, maxLength: 2048 })
const url = Type.String({ minLength: 1, maxLength: 4096, description: 'Public HTTP(S) URL. Fetch without find, section or offset first.' })
const ref = Type.String({ minLength: 1, maxLength: 128, description: 'Copy a full src: or doc: ref returned on this branch. Never invent refs. Omit provider for snapshots.' })
const batch = { minItems: 1, maxItems: 4, uniqueItems: true }
const domains = (description: string) => Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 253 }), { minItems: 1, maxItems: 8, description }))

export const searchParameters = Type.Object({
  query: Type.Optional(query),
  queries: Type.Optional(Type.Array(query, batch)),
  domains: domains('Only return sources at these hostnames or their subdomains, e.g. ["sqlite.org"]. Not a network permission.'),
  preferredDomains: domains('Rank matching hosts higher without excluding others. Applied locally, not sent to the provider.'),
  provider,
}, { additionalProperties: false })

export const fetchParameters = Type.Object({
  url: Type.Optional(url),
  urls: Type.Optional(Type.Array(url, batch)),
  ref: Type.Optional(ref),
  refs: Type.Optional(Type.Array(ref, batch)),
  find: Type.Optional(Type.String({ minLength: 1, maxLength: 256, description: 'Short literal. First fetch the URL or src: ref; then copy the returned doc: ref into ref and add find, not section.' })),
  section: Type.Optional(Type.Integer({ minimum: 1, description: 'Section number from the outline of one returned doc: ref, without find.' })),
  offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 4 * 1024 * 1024, description: 'Copy nextOffset for the same scope of one doc: ref (absolute UTF-16).' })),
  provider,
  cursor: Type.Optional(Type.String({ minLength: 1, maxLength: 64, description: 'Only for a prior nextCursor. Repeat the original URL to read the next cached page without a new network request.' })),
}, { additionalProperties: false })

export type WebFetchInput = Static<typeof fetchParameters>

function distinct(values: string[]) {
  return values.every(value => value.trim()) && new Set(values.map(value => value.trim())).size === values.length
}

export function searchQueries(input: Static<typeof searchParameters>) {
  if (!Check(searchParameters, input) || (input.query === undefined) === (input.queries === undefined))
    throw new Error('Invalid web search parameters')
  const queries = input.queries ?? [input.query!]
  if (!distinct(queries))
    throw new Error('Invalid web search parameters')
  return queries.map(value => value.trim())
}

function invalidFetch(reason: string): never {
  throw new Error(`Invalid web fetch parameters: ${reason}`)
}

export function fetchTargets(input: WebFetchInput) {
  if (!Check(fetchParameters, input))
    invalidFetch('Use only the declared fields and at most 4 distinct targets within the schema bounds.')
  const { url, urls, ref, refs, cursor, provider, find, section } = input
  if ([url, urls, ref, refs].filter(value => value !== undefined).length !== 1)
    invalidFetch('Supply exactly one of url, urls, ref or refs.')
  if (cursor && !url)
    invalidFetch('Use cursor only with the original url and a returned nextCursor.')
  if (find !== undefined && section !== undefined)
    invalidFetch('Use find or section, not both.')
  const local = (['find', 'section', 'offset'] as const).find(key => input[key] !== undefined)
  if (local && !ref?.startsWith('doc:'))
    invalidFetch(`First fetch the URL or src: ref without local options. Then copy one returned doc: ref into ref and add ${local}; omit url and provider.`)
  const targets = urls ?? refs ?? [url ?? ref!]
  if (!distinct(targets))
    invalidFetch('Supply distinct, nonblank targets.')
  if (ref || refs) {
    if (targets.some(target => !target.startsWith('src:') && !target.startsWith('doc:')))
      invalidFetch('Copy a returned src: or doc: ref; never invent refs.')
    if (provider && targets.some(target => target.startsWith('doc:')))
      invalidFetch('Omit provider for doc: snapshots.')
  }
  return targets
}
