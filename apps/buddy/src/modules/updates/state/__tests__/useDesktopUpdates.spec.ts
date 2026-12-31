import type { DesktopUpdateApi, DesktopUpdateCheckResult, DesktopUpdateState } from '@buddy-electron/shared/desktopUpdates'
import { deferred } from '@buddy-tests/deferred'
import { expect, it, vi } from 'vitest'
import { useDesktopUpdates } from '../useDesktopUpdates'

const result: DesktopUpdateCheckResult = { currentVersion: '1.0.0', latestVersion: '1.1.0', status: 'update_available', releaseUrl: 'https://github.com/useLexora/Lexora/releases/tag/v1.1.0', releaseNotes: 'Update' }
const latest: DesktopUpdateCheckResult = { ...result, latestVersion: '1.2.0', releaseUrl: 'https://github.com/useLexora/Lexora/releases/tag/v1.2.0', releaseNotes: 'New release' }
const empty: DesktopUpdateState = { channel: 'stable', revision: 0, checking: false, enabled: true, lastCheckedAt: null, lastSuccessfulCheckAt: null, checkFailed: false, ignoredVersion: null, result: null, notification: null, reminderDueAt: null }
const cached: DesktopUpdateState = { ...empty, revision: 1, result, delivery: { mode: 'release', reason: 'metadata-required', status: 'idle', version: null, progressPercent: 0 } }
const ready = { mode: 'restart', reason: 'system-package', status: 'ready', version: result.latestVersion, progressPercent: 100 } as const

function fixture(initial: DesktopUpdateState, overrides: Partial<DesktopUpdateApi> = {}) {
  let emit = (_state: DesktopUpdateState) => {}
  const check = vi.fn<() => Promise<DesktopUpdateCheckResult>>().mockResolvedValue(result)
  const store = useDesktopUpdates({
    checkForUpdates: check,
    updates: {
      download: async () => {},
      cancelDownload: async () => {},
      install: async () => {},
      openDownloadDirectory: async () => {},
      openPackage: async () => {},
      getCacheSummary: async () => ({ bytes: 0, files: 0 }),
      clearCache: async () => {},
      getState: async () => initial,
      onChanged: (listener) => {
        emit = listener
        return () => {}
      },
      acknowledge: async () => initial,
      takeReminder: async () => null,
      ...overrides,
    },
  })
  return { store, check, emit }
}

it('does not let a late startup snapshot overwrite newer availability or re-enable disabled notifications', async () => {
  const loading = deferred<DesktopUpdateState>()
  const { store, emit } = fixture(empty, { getState: () => loading.promise })
  const read = store.load()
  emit({ ...empty, revision: 2, enabled: false, result })
  loading.resolve({ ...empty, revision: 1 })
  await read
  expect(store.state.value).toMatchObject({ revision: 2, enabled: false, result })
  store.dispose()
  emit({ ...empty, revision: 3 })
  expect(store.state.value?.revision).toBe(2)
})

it('keeps manual errors retryable and discards replies after closing or disposal', async () => {
  const response = deferred<DesktopUpdateCheckResult>()
  const { store, check } = fixture(empty)
  check.mockRejectedValueOnce(new Error('offline')).mockReturnValueOnce(response.promise)
  await expect(store.check()).rejects.toThrow('offline')
  expect(store.details.value).toBeNull()
  const stale = store.check()
  store.closeDetails()
  response.resolve(result)
  await stale
  expect(store.details.value).toBeNull()
  await store.check()
  expect(store.details.value?.latestVersion).toBe('1.1.0')
  store.closeDetails()
  store.dispose()
  await store.check()
  expect(store.details.value).toBeNull()
})

it.each(['newer', 'closed', 'channel-changed'] as const)('refreshes missing package details without replacing the viewed release (%s)', async (outcome) => {
  const response = deferred<DesktopUpdateCheckResult>()
  const { store, check, emit } = fixture(cached)
  check.mockReturnValue(response.promise)
  await store.load()
  const opening = store.openDetails()
  expect(store.checking.value).toBe(true)
  expect(store.details.value).toEqual(result)
  if (outcome === 'closed')
    store.closeDetails()
  emit({ ...cached, channel: outcome === 'channel-changed' ? 'beta' : 'stable', revision: 2, result: latest, delivery: { mode: 'restart', reason: null, version: latest.latestVersion, status: 'available', progressPercent: 0 } })
  response.resolve(latest)
  await opening
  expect(store.details.value).toEqual(outcome === 'newer' ? result : null)
  expect(store.state.value?.result?.latestVersion).toBe(latest.latestVersion)
  store.dispose()
})

it.each(['ready', 'verifying', 'downloading'] as const)('opens a matching %s update before checking online, even on a cold start', async (status) => {
  const { store, check } = fixture({ ...cached, delivery: { ...ready, status }, checkFailed: true, checkFailure: { kind: 'rate-limit' } })
  await store.checkOrOpen()
  expect(store.details.value).toEqual(result)
  expect(store.checkFailure.value?.kind).toBe('rate-limit')
  expect(check).not.toHaveBeenCalled()
  check.mockRejectedValueOnce(new Error('offline'))
  await store.check()
  expect(check).toHaveBeenCalledOnce()
  expect(store.details.value).toEqual(result)
  expect(store.state.value?.delivery?.status).toBe(status)
  store.dispose()
})

it('keeps the previous candidate on failure without repeating a missing-metadata request on each open', async () => {
  const { store, check, emit } = fixture(cached)
  check.mockRejectedValueOnce(new Error('offline'))
  await store.checkOrOpen()
  expect(store.details.value).toEqual(result)
  expect(store.checkFailure.value).toEqual({ kind: 'unknown' })
  store.closeDetails()
  await store.openDetails()
  expect(check).toHaveBeenCalledOnce()
  await store.check()
  expect(store.checkFailure.value).toBeNull()
  store.closeDetails()
  await store.openDetails()
  expect(check).toHaveBeenCalledTimes(2)
  emit({ ...cached, result: latest, revision: 2 })
  check.mockResolvedValue(latest)
  await store.openDetails()
  store.closeDetails()
  await store.openDetails()
  expect(check).toHaveBeenCalledTimes(3)
  expect(store.details.value).toEqual(latest)
  store.dispose()
})

it.each([
  { name: 'a previous up-to-date result', result: { ...result, latestVersion: result.currentVersion, status: 'up_to_date' as const } },
  { name: 'a beta release on stable', result: { ...result, latestVersion: '1.1.0-beta.1' } },
  { name: 'an empty result', result: null },
])('never presents $name as a current result when a check fails', async ({ result }) => {
  const { store, check } = fixture({ ...cached, result, delivery: { ...ready, version: result?.latestVersion ?? null } })
  check.mockRejectedValueOnce(new Error('offline'))
  await expect(store.checkOrOpen()).rejects.toThrow('offline')
  expect(store.details.value).toBeNull()
  expect(store.available.value).toBeNull()
  store.dispose()
})

it('does not offer a package belonging to a different release and ignores a late failure after switching channels', async () => {
  const { store, check, emit } = fixture({ ...cached, result: latest, delivery: ready })
  await store.load()
  const response = deferred<DesktopUpdateCheckResult>()
  check.mockReturnValue(response.promise)
  const pending = store.checkOrOpen()
  expect(store.checking.value).toBe(true)
  expect(store.details.value).toBeNull()
  emit({ ...empty, channel: 'beta', revision: 2 })
  response.reject(new Error('aborted'))
  await pending
  expect(store.details.value).toBeNull()
  expect(store.checkFailure.value).toBeNull()
  store.dispose()
})

it.each(['ignore', 'snooze'] as const)('a late response does not reopen a version dismissed by %s', async (action) => {
  const response = deferred<DesktopUpdateCheckResult>()
  const { store, check } = fixture(cached)
  await store.load()
  check.mockReturnValueOnce(response.promise)
  const pending = store.checkOrOpen()
  if (action === 'ignore')
    await store.ignore(result.latestVersion)
  else
    await store.snooze(result.latestVersion, '30-minutes')
  response.reject(new Error('offline'))
  await pending
  expect(store.details.value).toBeNull()
  expect(store.checkFailure.value).toBeNull()
  store.dispose()
})

it('finishes a pending snooze if the failed check falls back to the same release before the decision returns', async () => {
  const response = deferred<DesktopUpdateCheckResult>()
  const decision = deferred<DesktopUpdateState>()
  const { store, check } = fixture(cached, { acknowledge: () => decision.promise })
  await store.load()
  check.mockReturnValueOnce(response.promise)
  const pending = store.checkOrOpen()
  const snooze = store.snooze(result.latestVersion, 'tomorrow')
  response.reject(new Error('offline'))
  await pending
  expect(store.details.value).toEqual(result)
  decision.resolve({ ...cached, revision: 2, reminderDeferredUntil: Date.now() + 1000 })
  await snooze
  expect(store.details.value).toBeNull()
  store.dispose()
})

it.each(['ignore', 'snooze'] as const)('a late %s does not close a reopened dialog for the same version', async (action) => {
  const decision = deferred<DesktopUpdateState>()
  const { store } = fixture({ ...cached, delivery: ready }, { acknowledge: () => decision.promise })
  await store.checkOrOpen()
  const pending = action === 'ignore' ? store.ignore(result.latestVersion) : store.snooze(result.latestVersion, 'tomorrow')
  store.closeDetails()
  await store.checkOrOpen()
  decision.resolve({ ...cached, delivery: ready, revision: 2, ignoredVersion: action === 'ignore' ? result.latestVersion : null })
  await pending
  expect(store.details.value).toEqual(result)
  store.dispose()
})
