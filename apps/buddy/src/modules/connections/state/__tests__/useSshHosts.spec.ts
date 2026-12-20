import type { LexoraDesktopApi } from '@buddy-electron/shared/desktopApi'
import type { SshHost } from '@buddy-shared/spaces/linuxWorkspace'
import { afterEach, expect, it, vi } from 'vitest'
import { useSshHosts } from '../useSshHosts'

type SshApi = LexoraDesktopApi['app']['ssh']
const host: SshHost = { alias: 'build', address: 'dev@build.example.test:22', available: true, enabled: true, target: 'linux-x64' }

async function fixture() {
  const ssh = {
    listHosts: vi.fn<SshApi['listHosts']>().mockResolvedValue([host]),
    test: vi.fn<SshApi['test']>().mockResolvedValue(null),
    updateHost: vi.fn<SshApi['updateHost']>().mockResolvedValue(null),
  }
  vi.stubGlobal('window', { lexoraDesktop: { app: { ssh } } })
  const state = useSshHosts()
  await state.refresh()
  return { ssh, state }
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
  ssh.listHosts.mockResolvedValueOnce([{ ...host, name: 'Build server' }])
  await state.refresh()
  expect(state.results.get(host.alias)).toEqual(failed)
  await state.test(host)
  expect(state.results.get(host.alias)?.issue).toBeNull()
  ssh.listHosts.mockResolvedValueOnce([{ ...host, enabled: false }])
  await state.update(host, 'disable')
  expect(state.results.has(host.alias)).toBe(false)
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

it('discards confirmed import results when the host disappears or its connection identity changes', async () => {
  const { ssh, state } = await fixture()
  await state.refreshVerified(host.alias)
  expect(state.results.get(host.alias)?.issue).toBeNull()
  ssh.listHosts.mockResolvedValueOnce([{ ...host, fingerprint: 'new-fingerprint' }])
  await state.refresh()
  expect(state.results.has(host.alias)).toBe(false)
  await state.refreshVerified(host.alias)
  ssh.listHosts.mockResolvedValueOnce([])
  await state.refresh()
  expect(state.results.has(host.alias)).toBe(false)
})
