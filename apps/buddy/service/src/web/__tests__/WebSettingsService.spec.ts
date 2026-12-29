import type { WebSearchModelSelection } from '../../../../shared/network/webProtocol'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { DEFAULT_WEB_SETTINGS, webSettingsSchema } from '../../../../shared/network/webProtocol'
import { openBuddyDatabase } from '../../storage/database'
import { BUDDY_SCHEMA_MIGRATIONS } from '../../storage/schema'
import { createWorkspaceRepository } from '../../storage/workspaceRepository'
import { WebSettingsService } from '../WebSettingsService'

function fixture(canUseSearchModel: (selection: WebSearchModelSelection) => Promise<boolean> = async () => false) {
  const database = openBuddyDatabase({ databasePath: ':memory:' })
  let key: string | null = null
  let failing = false
  const service = new WebSettingsService(createWorkspaceRepository(database), {
    read: async () => key,
    write: async (value) => {
      if (failing)
        throw new Error('fixture-private-credential-failure')
      key = value
    },
  }, canUseSearchModel)
  return { service, database, fail: () => {
    failing = true
  } }
}

describe('web settings ownership', () => {
  it('persists only explicit model IDs, preserves stale choices through unrelated saves and clears back to follow', async () => {
    const selection = { providerId: 'search-service', modelId: 'family:search' }
    let enabled = true
    const { service, database } = fixture(async model => enabled && model.providerId === selection.providerId && model.modelId === selection.modelId)
    try {
      const previous = service.get()
      expect(previous).not.toHaveProperty('searchModel')
      previous.search.find(source => source.provider === 'native')!.enabled = false
      const saved = { ...previous, searchModel: selection }
      const changes: unknown[] = []
      service.onDidChange(change => changes.push(change))
      await service.save(saved)
      expect(service.repository.get('buddy.web')).toEqual(saved)
      expect((await service.saveCredential({ key: 'fixture-private-key' })).settings).toEqual(saved)
      enabled = false
      await expect(service.save({ ...saved, searchModel: { ...selection, providerId: 'another' } })).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' })
      await expect(service.save({ ...saved, searchModel: { ...selection, modelId: 'another' } })).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' })
      expect(service.get()).toEqual(saved)
      saved.fetch.render = false
      await service.save(saved)
      expect((await service.snapshot()).settings).toEqual(saved)
      expect(JSON.stringify([changes, service.repository.get('buddy.web')])).not.toContain('fixture-private-key')
      await service.save({ ...saved, searchModel: undefined })
      expect(service.repository.get('buddy.web')).not.toHaveProperty('searchModel')
      expect(service.get()).not.toHaveProperty('searchModel')
    }
    finally {
      await service.dispose()
      database.close()
    }
  })

  it('rejects malformed or credential-bearing search model settings rather than treating them as follow', () => {
    const selection = { providerId: 'service', modelId: 'search' }
    for (const searchModel of [null, {}, { ...selection, providerId: ' ' }, { ...selection, modelId: '' }, { ...selection, apiKey: 'fixture-private-key' }, { ...selection, headers: {} }])
      expect(webSettingsSchema.safeParse({ ...DEFAULT_WEB_SETTINGS, searchModel }).success).toBe(false)
  })

  it('publishes the durable disable before a credential mutation fails', async () => {
    const { service, database, fail } = fixture()
    try {
      await service.saveCredential({ key: 'fixture-private-credential' })
      const settings = service.get()
      settings.fetch.remote = true
      await service.save(settings)
      const changes: unknown[] = []
      service.onDidChange(change => changes.push(change))
      fail()
      await expect(service.saveCredential({ key: null })).rejects.toThrow('fixture-private-credential-failure')
      expect(service.get().fetch.remote).toBe(false)
      expect(changes).toMatchObject([{ kind: 'settings-committed', settings: { fetch: { remote: false } } }, { kind: 'credential-failed', tavilyKeyConfigured: null }])
      expect(JSON.stringify(changes)).not.toContain('fixture-private')
      await service.dispose()
    }
    finally { database.close() }
  })
  it('fences a late credential read and suppresses unchanged read observations', async () => {
    const { service, database } = fixture()
    const delayed = Promise.withResolvers<string | null>()
    const original = service.secrets.read
    let delay = true
    service.secrets.read = () => {
      if (delay) {
        delay = false
        return delayed.promise
      }
      return original()
    }
    try {
      const changes: unknown[] = []
      service.onDidChange(change => changes.push(change))
      const reading = service.getTavilyKey()
      await service.saveCredential({ key: 'fixture-only-key' })
      const revision = service.state.revision
      delayed.resolve(null)
      await reading
      expect(service.state).toMatchObject({ revision, tavilyKeyConfigured: true })
      await service.getTavilyKey()
      expect(service.state.revision).toBe(revision)
      expect(JSON.stringify(changes)).not.toContain('fixture-only-key')
      await service.dispose()
    }
    finally { database.close() }
  })

  it('saving credentials grants no usage, clearing them revokes both uses, readding does not reenable', async () => {
    const { service, database } = fixture()
    try {
      const unauthorized = service.get()
      unauthorized.fetch.remote = true
      await expect(service.save(unauthorized)).rejects.toThrow()
      expect(service.get().fetch.remote).toBe(false)
      expect(await service.saveCredential({ key: 'fixture-only-key' })).toMatchObject({ settings: DEFAULT_WEB_SETTINGS, tavilyKeyConfigured: true })
      const settings = service.get()
      settings.search.find(source => source.provider === 'tavily')!.enabled = true
      settings.fetch.remote = true
      await service.save(settings)
      expect(await service.saveCredential({ key: null })).toMatchObject({ tavilyKeyConfigured: false, settings: { fetch: { remote: false } } })
      const saved = await service.saveCredential({ key: 'replacement-fixture-key' })
      expect(saved.settings.search.find(source => source.provider === 'tavily')!.enabled).toBe(false)
      expect(saved.settings.fetch.remote).toBe(false)
    }
    finally { database.close() }
  })
  it('preserves previous switches and fixed priority during the one-time settings migration', () => {
    const database = new DatabaseSync(':memory:')
    try {
      for (const migration of BUDDY_SCHEMA_MIGRATIONS.filter(m => m.version <= 7))
        database.exec(migration.sql)
      const repository = createWorkspaceRepository(database)
      repository.set('buddy.web', { search: { native: false, tavily: true, bing: true, brave: false }, fetch: { local: true, render: false, tavily: true } }, '2026-09-05T00:00:00Z')
      database.exec(BUDDY_SCHEMA_MIGRATIONS.find(m => m.version === 8)!.sql)
      expect(repository.get('buddy.web')).toEqual({
        search: [
          { provider: 'native', enabled: false },
          { provider: 'tavily', enabled: true },
          { provider: 'bing', enabled: true },
          { provider: 'brave', enabled: false },
        ],
        fetch: { render: false, remote: true },
      })
    }
    finally { database.close() }
  })

  it.each([true, false])('drops only the retired site toggle (%s) on read without changing provider order, model or permissions', async (enabled) => {
    const { service, database } = fixture()
    try {
      const search = structuredClone(DEFAULT_WEB_SETTINGS.search).reverse()
      search[0]!.enabled = false
      const settings = { search, searchModel: { providerId: 'fixture', modelId: 'selected' }, fetch: { render: false, remote: false } }
      const stored = { ...settings, search: [...search.slice(0, 2), { provider: 'official', enabled }, ...search.slice(2)] }
      service.repository.set('buddy.web', stored, '2026-09-05T00:00:00Z')
      expect((await service.snapshot()).settings).toEqual(settings)
      expect(service.repository.get('buddy.web')).toEqual(stored)
      expect(webSettingsSchema.safeParse(stored).success).toBe(false)
      await service.save(settings)
      expect(service.repository.get('buddy.web')).toEqual(settings)
    }
    finally { database.close() }
  })

  it('appends new catalog sources when reading without resetting saved order or permissions', async () => {
    const { service, database } = fixture()
    try {
      const repository = createWorkspaceRepository(database)
      const previous = {
        search: [{ provider: 'brave', enabled: false }, { provider: 'tavily', enabled: true }, { provider: 'native', enabled: false }, { provider: 'bing', enabled: true }],
        fetch: { render: false, remote: true },
      }
      repository.set('buddy.web', previous, '2026-09-05T00:00:00Z')
      const expected = { ...previous, search: [...previous.search, { provider: 'google', enabled: true }, { provider: 'duckduckgo', enabled: true }] }
      expect(service.get()).toEqual(expected)
      expect(repository.get('buddy.web')).toEqual(previous)
      expect(webSettingsSchema.safeParse(service.get()).success).toBe(true)
      await service.saveCredential({ key: 'fixture-only-key' })
      await service.save(expected)
      expect(repository.get('buddy.web')).toEqual(expected)
      expect(service.get()).toEqual(expected)
    }
    finally { database.close() }
  })
})
