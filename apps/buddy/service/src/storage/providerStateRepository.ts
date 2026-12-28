import type { DatabaseSync } from 'node:sqlite'
import type { ProviderRequestHeader } from '../../../shared/providers/providerHeaders'
import { providerRequestHeadersSchema } from '../../../shared/providers/providerHeaders'

export interface ProviderStateRecord {
  providerId: string
  enabled: boolean
  createdAt: string
  updatedAt: string
}

export interface ProviderStateRepository {
  getRequestHeaders: (providerId: string) => ProviderRequestHeader[]
  listRequestHeaders: (providerIds: readonly string[]) => Map<string, ProviderRequestHeader[]>
  setRequestHeaders: (providerId: string, headers: readonly ProviderRequestHeader[]) => void
  findByProviderId: (providerId: string) => ProviderStateRecord | null
  list: () => ProviderStateRecord[]
  remove: (providerId: string) => boolean
  upsert: (record: ProviderStateRecord) => ProviderStateRecord
}

interface ProviderStateRow {
  provider_id: string
  enabled: number
  created_at: string
  updated_at: string
}

export function createProviderStateRepository(database: DatabaseSync): ProviderStateRepository {
  const find = database.prepare('SELECT * FROM provider_states WHERE provider_id = ?')
  const list = database.prepare('SELECT * FROM provider_states ORDER BY created_at, provider_id')
  const remove = database.prepare('DELETE FROM provider_states WHERE provider_id = ?')
  const upsert = database.prepare(`
    INSERT INTO provider_states (provider_id, enabled, created_at, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT (provider_id) DO UPDATE SET
      enabled = excluded.enabled,
      updated_at = excluded.updated_at
  `)

  return {
    getRequestHeaders(providerId) {
      const row = database.prepare('SELECT request_headers_json FROM provider_states WHERE provider_id = ?').get(providerId) as { request_headers_json: string } | undefined
      return row ? providerRequestHeadersSchema.parse(JSON.parse(row.request_headers_json)) : []
    },
    listRequestHeaders(providerIds) {
      const rows = database.prepare(`
        SELECT provider_id, request_headers_json FROM provider_states
        WHERE provider_id IN (SELECT value FROM json_each(?)) AND request_headers_json <> '[]'
      `).all(JSON.stringify(providerIds)) as { provider_id: string, request_headers_json: string }[]
      return new Map(rows.map(row => [row.provider_id, providerRequestHeadersSchema.parse(JSON.parse(row.request_headers_json))]))
    },
    setRequestHeaders(providerId, headers) {
      const result = database.prepare('UPDATE provider_states SET request_headers_json = ?, updated_at = ? WHERE provider_id = ?')
        .run(JSON.stringify(providerRequestHeadersSchema.parse(headers)), new Date().toISOString(), providerId)
      if (Number(result.changes) !== 1)
        throw new Error('Provider state does not exist')
    },
    findByProviderId(providerId) {
      const row = find.get(providerId) as ProviderStateRow | undefined
      return row ? toProviderState(row) : null
    },
    list() {
      return (list.all() as unknown as ProviderStateRow[]).map(toProviderState)
    },
    remove(providerId) {
      return Number(remove.run(providerId).changes) === 1
    },
    upsert(record) {
      upsert.run(record.providerId, Number(record.enabled), record.createdAt, record.updatedAt)
      return requireProviderState(find.get(record.providerId))
    },
  }
}

function requireProviderState(value: unknown): ProviderStateRecord {
  const row = value as ProviderStateRow | undefined
  if (!row)
    throw new Error('Lexora Buddy provider state was not persisted')
  return toProviderState(row)
}

function toProviderState(row: ProviderStateRow): ProviderStateRecord {
  return {
    providerId: row.provider_id,
    enabled: row.enabled === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}
