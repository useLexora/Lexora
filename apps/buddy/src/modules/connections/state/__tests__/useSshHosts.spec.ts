import type { LexoraDesktopApi } from '@buddy-electron/shared/desktopApi'
import type { SshHost } from '@buddy-shared/spaces/linuxWorkspace'
import { afterEach, expect, it, vi } from 'vitest'
import { useSshHosts } from '../useSshHosts'

type SshApi = LexoraDesktopApi['app']['ssh']
const host: SshHost = { alias: 'build', binding: 'a'.repeat(64), address: 'dev@build.example.test:22', configModifiedAt: 1000, available: true, enabled: true, target: 'linux-x64' }
const manual: SshHost = {
  ...host,
  alias: 'manual:12345678-0000-4000-8000-123456789abc',
  binding: 'b'.repeat(64),
  configModifiedAt: undefined,
  manual: { name: 'Build', hostname: 'build.example.test', port: 22, user: 'dev' },
  passwordSaved: false,
  fingerprint: 'original',
}

async function reopen() {
  const state = useSshHosts()
  await state.refresh()
  return state
}

async function fixture(initial = host) {
  const cache = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => cache.get(key) ?? null,
    setItem: (key: string, value: string) => cache.set(key, value),
    removeItem: (key: string) => cache.delete(key),
  })
  const ssh = {
    listHosts: vi.fn<SshApi['listHosts']>().mockResolvedValue([initial]),
    test: vi.fn<SshApi['test']>().mockResolvedValue(null),
    updateHost: vi.fn<SshApi['updateHost']>().mockResolvedValue(null),
    passwordChange: vi.fn<SshApi['passwordChange']>().mockResolvedValue(null),
  }
  vi.stubGlobal('window', { lexoraDesktop: { app: { ssh } } })
  return { ssh, cache, state: await reopen() }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

it('retains a failed test across a list refresh, and replaces it only with a new test of that host', async () => {
  const { ssh, state } = await fixture()
  ssh.test.mockResolvedValueOnce('authentication')
  await state.test(host)
  const failed = state.results.get(host.alias)
  expect(failed?.issue).toBe('authentication')
  expect((await reopen()).results.get(host.alias)).toEqual(failed)
  ssh.listHosts.mockResolvedValueOnce([{ ...host, name: 'Build server' }])
  await state.refresh()
  expect(state.results.get(host.alias)).toEqual(failed)
  await state.test(host)
  expect(state.results.get(host.alias)?.issue).toBeNull()
  ssh.listHosts.mockResolvedValueOnce([{ ...host, enabled: false }])
  await state.update(host, 'disable')
  expect(state.results.has(host.alias)).toBe(false)
  expect((await reopen()).results.size).toBe(0)
})

it('does not apply a late response to a different SSH endpoint with the same alias', async () => {
  const { ssh, state } = await fixture()
  const response = Promise.withResolvers<null>()
  ssh.test.mockReturnValueOnce(response.promise)
  const testing = state.test(host)
  ssh.listHosts.mockResolvedValueOnce([{ ...host, address: 'dev@new.example.test:22' }])
  await state.refresh()
  response.resolve(null)
  await testing
  expect(state.results.has(host.alias)).toBe(false)
  expect(state.pending.has(host.alias)).toBe(false)
})

it('restores a verified import without a probe and discards it when the binding or OpenSSH configuration changes', async () => {
  const { ssh, state, cache } = await fixture()
  await state.refreshVerified(host)
  const result = state.results.get(host.alias)
  expect(result).toEqual({ issue: null, testedAt: expect.any(Number) })
  expect((await reopen()).results.get(host.alias)).toEqual(result)
  expect(JSON.stringify([...cache])).not.toContain('build')
  ssh.listHosts.mockResolvedValueOnce([{ ...host, binding: 'c'.repeat(64) }])
  expect((await reopen()).results.size).toBe(0)
  ssh.listHosts.mockResolvedValue([{ ...host, configModifiedAt: 2000 }])
  expect((await reopen()).results.size).toBe(0)
  await state.refreshVerified(host)
  expect(state.results.size).toBe(0)
  expect(cache.size).toBe(0)
})

it('keeps temporary credentials in memory, preserves a saved test across rename and clears it on password deletion', async () => {
  const { ssh, state, cache } = await fixture(manual)
  const { alias } = manual
  await state.refreshVerified(manual)
  await state.test(manual, 'session-only')
  await state.refresh()
  expect(state.results.get(alias)?.issue).toBeNull()
  expect(cache.size).toBe(0)
  expect((await reopen()).results.size).toBe(0)

  const saved = { ...manual, passwordSaved: true }
  ssh.listHosts.mockResolvedValue([saved])
  await state.change({ action: 'save', alias, password: 'saved-secret' })
  const result = state.results.get(alias)
  expect(result?.issue).toBeNull()
  expect(JSON.stringify([...cache])).not.toMatch(/saved-secret|test-only|build|original/)
  ssh.listHosts.mockResolvedValue([{ ...saved, name: 'Renamed' }])
  await state.change({ action: 'rename', alias, name: 'Renamed' })
  expect((await reopen()).results.get(alias)).toEqual(result)
  ssh.listHosts.mockResolvedValue([manual])
  await state.change({ action: 'delete', alias })
  expect(cache.size).toBe(0)
  expect(state.results.size).toBe(0)
})

it('drops results when a host disappears or the host key changes', async () => {
  const saved = { ...manual, passwordSaved: true }
  const { ssh, state, cache } = await fixture(saved)
  await state.refreshVerified(saved)
  ssh.listHosts.mockResolvedValue([{ ...saved, fingerprint: 'changed' }])
  await state.refresh()
  expect(state.results.size).toBe(0)
  expect(cache.size).toBe(0)
  await state.refreshVerified(saved)
  ssh.listHosts.mockResolvedValue([])
  await state.refresh()
  expect(state.results.size).toBe(0)
  expect(cache.size).toBe(0)
})

it('blocks stale SSH actions until revalidated and retains a confirmed removal when reloading fails', async () => {
  const { ssh, state } = await fixture(manual)
  ssh.listHosts.mockRejectedValueOnce(new Error('offline'))
  await state.refresh()
  expect(state.hosts.value).toEqual([manual])
  expect(await state.test(manual)).toBe('disabled')
  expect(await state.change({ alias: manual.alias, action: 'delete' })).toBe('unavailable')
  expect(await state.update(manual, 'remove')).toBe('unavailable')
  expect(ssh.test).not.toHaveBeenCalled()
  expect(ssh.passwordChange).not.toHaveBeenCalled()
  expect(ssh.updateHost).not.toHaveBeenCalled()
  const retry = state.refresh()
  expect(state.listFailed.value).toBe(true)
  await retry
  expect(state.listFailed.value).toBe(false)
  ssh.listHosts.mockRejectedValueOnce(new Error('offline'))
  expect(await state.update(manual, 'remove')).toBeNull()
  expect(state.hosts.value).toEqual([])
  expect(state.listFailed.value).toBe(true)
})

it('isolates corrupt or unavailable history from listing, testing and removing hosts', async () => {
  const { ssh, state, cache } = await fixture()
  await state.test(host)
  const [key] = [...cache.keys()]
  for (const value of ['{', { issue: 'unknown', testedAt: 1000 }, { issue: null, testedAt: Number.MAX_SAFE_INTEGER }]) {
    cache.set(key!, typeof value === 'string' ? value : JSON.stringify({ enabled: true, configModifiedAt: 1000, ...value }))
    expect((await reopen()).results.size).toBe(0)
  }
  function denied() {
    throw new Error('storage denied')
  }
  vi.stubGlobal('localStorage', { getItem: denied, setItem: denied, removeItem: denied })
  const reopened = await reopen()
  expect(reopened.hosts.value).toEqual([host])
  ssh.test.mockResolvedValueOnce('authentication')
  expect(await reopened.test(host)).toBe('authentication')
  expect(reopened.results.get(host.alias)?.issue).toBe('authentication')
  ssh.listHosts.mockResolvedValue([])
  expect(await reopened.update(host, 'remove')).toBeNull()
  expect(reopened.results.size).toBe(0)
})
