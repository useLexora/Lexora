import type { WorkspaceRuntimeCache, WslDistribution, WslPreparationResult } from '@buddy-shared/releases/workspaceRuntime'
import { expect, it, onTestFinished, vi } from 'vitest'
import { effectScope } from 'vue'
import { useWorkspaceConnections } from '../useWorkspaceConnections'

const distribution = { id: 'a162a836-d6ac-4fde-b821-10576303020a', name: 'Test Linux' }
const cache: WorkspaceRuntimeCache = {
  version: '1.2.3',
  entries: [{ target: 'linux-x64', status: 'verified', verification: 'release', bytes: 123 }],
}

function fixture(supported = true) {
  const wsl = {
    supported,
    listDistributions: vi.fn<() => Promise<WslDistribution[]>>().mockResolvedValue([distribution]),
    prepare: vi.fn<() => Promise<WslPreparationResult>>(),
    installLocal: vi.fn().mockResolvedValue({ status: 'canceled' }),
  }
  const workspaceRuntime = {
    inspect: vi.fn<() => Promise<WorkspaceRuntimeCache>>().mockResolvedValue(cache),
    manage: vi.fn().mockResolvedValue({ status: 'done' }),
  }
  vi.stubGlobal('window', { lexoraDesktop: { app: { wsl, workspaceRuntime } } })
  const scope = effectScope()
  onTestFinished(() => scope.stop())
  return { state: scope.run(useWorkspaceConnections)!, wsl, workspaceRuntime }
}

it('keeps cache verification independent of WSL preparation and rejected or canceled operations', async () => {
  const { state, wsl, workspaceRuntime } = fixture()
  await state.refresh()
  expect(state.runtimeReady.value).toBe(true)
  expect(state.ready(distribution.id)).toBe(false)
  expect(wsl.prepare).not.toHaveBeenCalled()
  expect(workspaceRuntime.manage).not.toHaveBeenCalled()
  expect(await state.prepare(distribution, true)).toEqual({ status: 'canceled' })
  expect(state.ready(distribution.id)).toBe(false)
  wsl.prepare.mockRejectedValueOnce(new Error('Unavailable'))
  expect(await state.prepare(distribution, false)).toMatchObject({ status: 'failed' })
  expect(state.ready(distribution.id)).toBe(false)
  expect(state.busy.value).toBe(false)
})

it('only offers verified local archives for the matching architecture without marking WSL prepared', async () => {
  const { state, workspaceRuntime } = fixture()
  const entry = { ...cache.entries[0]!, status: 'missing' as const }
  const old = { target: entry.target, version: '1.2.2', bytes: 1024, archiveDigest: 'a'.repeat(64) }
  const verified = { ...old, verified: true, version: '1.2.1', archiveDigest: 'b'.repeat(64) }
  workspaceRuntime.inspect.mockResolvedValueOnce({ ...cache, entries: [entry], previous: [old, { ...verified, target: 'linux-arm64' }] })
  await state.refresh()
  expect(state.runtimeReady.value).toBe(false)
  expect(state.packages.value[0]).toMatchObject({ status: 'update', previous: old })
  workspaceRuntime.inspect.mockResolvedValueOnce({ ...cache, entries: [entry], previous: [{ ...old, verified: false }, verified] })
  await state.refreshRuntime()
  expect(state.runtimeReady.value).toBe(true)
  expect(state.packages.value[0]).toMatchObject({ status: 'verified', previous: verified, entry: { status: 'missing' } })
  expect(state.ready(distribution.id)).toBe(false)
})

it('keeps the previous target check when the replacement file picker is canceled', async () => {
  const { state, wsl } = fixture()
  await state.refresh()
  const check = Promise.withResolvers<WslPreparationResult>()
  wsl.prepare.mockReturnValueOnce(check.promise)
  const online = state.prepare(distribution, false)
  const local = state.prepare(distribution, true)
  const release = { version: cache.version, target: 'linux-arm64' } as const
  check.resolve({ status: 'ready', ...release })
  expect(await online).toEqual({ status: 'canceled' })
  expect(await local).toEqual({ status: 'ready', ...release })
  expect(state.distributions.value).toEqual([{ ...distribution, prepared: release }])
  expect(state.ready(distribution.id)).toBe(true)
  expect(state.busy.value).toBe(false)
})

it('discards a late successful scan after a newer failure and recovers after a new scan', async () => {
  const { state, wsl } = fixture()
  const first = Promise.withResolvers<WslDistribution[]>()
  wsl.listDistributions.mockReturnValueOnce(first.promise).mockRejectedValueOnce(new Error('Unavailable'))
  const scan = state.refreshWsl()
  await state.refreshWsl()
  first.resolve([distribution])
  await scan
  expect(state.listFailed.value).toBe(true)
  expect(state.distributions.value).toEqual([])
  await state.refreshWsl()
  expect(state.listFailed.value).toBe(false)
  expect(state.distributions.value).toEqual([distribution])
})

it('keeps a failed WSL listing visible but unusable until a successful rescan', async () => {
  const { state, wsl } = fixture()
  const prepared = { ...distribution, prepared: { version: cache.version, target: 'linux-x64' as const } }
  wsl.listDistributions.mockResolvedValueOnce([prepared]).mockRejectedValueOnce(new Error('offline'))
  await state.refreshWsl()
  expect(state.ready(distribution.id)).toBe(true)
  await state.refreshWsl()
  expect(state.distributions.value).toEqual([prepared])
  expect(state.ready(distribution.id)).toBe(false)
  expect(await state.prepare(distribution, false)).toEqual({ status: 'canceled' })
  expect(wsl.prepare).not.toHaveBeenCalled()
  const retry = state.refreshWsl()
  expect(state.listFailed.value).toBe(true)
  expect(state.ready(distribution.id)).toBe(false)
  await retry
  expect(state.listFailed.value).toBe(false)
  expect(state.distributions.value).toEqual([distribution])
})

it('uses the last runtime snapshot during a recheck without allowing concurrent cache mutations', async () => {
  const { state, workspaceRuntime } = fixture()
  const first = state.refresh()
  expect(state.inspecting.value).toBe(true)
  await first
  const deferred = Promise.withResolvers<WorkspaceRuntimeCache>()
  workspaceRuntime.inspect.mockReturnValueOnce(deferred.promise)
  const refresh = state.refresh()
  expect(state.inspecting.value).toBe(false)
  expect(state.runtimeReady.value).toBe(true)
  expect(await state.manage({ type: 'download', target: 'linux-x64' })).toEqual({ status: 'canceled' })
  expect(workspaceRuntime.manage).not.toHaveBeenCalled()
  await state.refreshRuntime()
  deferred.resolve({ ...cache, entries: [] })
  await refresh
  expect(state.runtimeReady.value).toBe(true)
  expect(state.busy.value).toBe(false)
})

it('does not supersede the post-download verification when the map reopens', async () => {
  const { state, workspaceRuntime } = fixture(false)
  const verifying = Promise.withResolvers<WorkspaceRuntimeCache>()
  workspaceRuntime.inspect.mockReturnValueOnce(verifying.promise)
  const download = state.manage({ type: 'download', target: 'linux-x64' })
  await vi.waitFor(() => expect(workspaceRuntime.inspect).toHaveBeenCalledOnce())
  await state.refresh()
  verifying.resolve(cache)
  expect(await download).toEqual({ status: 'done' })
  expect(state.runtimeReady.value).toBe(true)
})

it('checks the selected architecture again after a cache mutation, without WSL on other platforms', async () => {
  const { state, wsl, workspaceRuntime } = fixture(false)
  await state.refresh()
  expect(state.distributions.value).toEqual([])
  expect(wsl.listDistributions).not.toHaveBeenCalled()
  expect(state.runtimeReady.value).toBe(true)
  workspaceRuntime.inspect.mockResolvedValueOnce({ version: cache.version, entries: [{ ...cache.entries[0]!, status: 'invalid' }] })
  expect(await state.manage({ type: 'download', target: 'linux-x64' })).toEqual({ status: 'failed', reason: 'verification' })
  expect(state.runtimeReady.value).toBe(false)
  expect(await state.manage({ type: 'verify', target: 'linux-x64' })).toEqual({ status: 'done' })
  expect(state.runtimeReady.value).toBe(true)
  expect(workspaceRuntime.manage).toHaveBeenCalledOnce()
})
