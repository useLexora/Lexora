import type { WorkspaceRuntimeCache, WorkspaceRuntimeCacheAction, WorkspaceRuntimeCacheResult, WorkspaceRuntimeTarget, WslDistribution, WslPreparationResult } from '@buddy-shared/releases/workspaceRuntime'
import { computed, onScopeDispose, shallowRef } from 'vue'
import { requireDesktopApi } from '@/platform/desktop/desktopApi'

type RuntimeOperation = WorkspaceRuntimeCacheAction | { type: 'verify', target: WorkspaceRuntimeTarget }
type Preparation = WslPreparationResult | { status: 'canceled' }

export function useWorkspaceConnections() {
  const wslSupported = window.lexoraDesktop?.app.wsl?.supported === true
  const distributions = shallowRef<WslDistribution[]>([])
  const listing = shallowRef(false)
  const listFailed = shallowRef(false)
  const preparing = shallowRef<{ id: string, local: boolean, result: Promise<Preparation> } | null>(null)
  const cache = shallowRef<WorkspaceRuntimeCache | null>(null)
  const inspecting = shallowRef(false)
  const operation = shallowRef<RuntimeOperation | null>(null)
  const progress = shallowRef<number>()
  const packages = computed(() => cache.value?.entries.map((entry) => {
    const history = cache.value?.previous?.filter(item => item.target === entry.target)
    const compatible = history?.find(item => item.compatible === true)
    const previous = entry.status === 'missing' ? compatible ?? history?.[0] : entry.status === 'invalid' ? compatible : undefined
    const status = previous ? previous.compatible === true ? 'verified' as const : 'update' as const : entry.status
    return { entry, previous, status }
  }) ?? [])
  const runtimeReady = computed(() => packages.value.some(item => item.status === 'verified'))
  const busy = computed(() => !!operation.value || !!preparing.value)
  let listGeneration = 0
  let cacheGeneration = 0
  let disposed = false

  onScopeDispose(() => {
    disposed = true
    listGeneration++
    cacheGeneration++
  })

  function ready(id: string) {
    return !!distributions.value.find(item => item.id === id)?.prepared
  }

  async function refreshWsl() {
    if (!wslSupported || preparing.value || disposed)
      return
    const generation = ++listGeneration
    listing.value = true
    listFailed.value = false
    try {
      const items = await requireDesktopApi().app.wsl.listDistributions()
      if (generation === listGeneration) {
        distributions.value = items
        return items.length
      }
    }
    catch {
      if (generation === listGeneration) {
        distributions.value = []
        listFailed.value = true
      }
    }
    finally {
      if (generation === listGeneration)
        listing.value = false
    }
  }

  async function refreshRuntime() {
    if (disposed)
      return
    const generation = ++cacheGeneration
    inspecting.value = true
    try {
      const snapshot = await requireDesktopApi().app.workspaceRuntime.inspect()
      if (generation === cacheGeneration)
        cache.value = snapshot
      return snapshot
    }
    catch {
      if (generation === cacheGeneration)
        cache.value = null
    }
    finally {
      if (generation === cacheGeneration)
        inspecting.value = false
    }
  }

  async function refresh() {
    await Promise.all([refreshRuntime(), refreshWsl()])
  }

  async function manage(action: RuntimeOperation): Promise<WorkspaceRuntimeCacheResult> {
    if (disposed || busy.value || inspecting.value)
      return { status: 'canceled' }
    operation.value = action
    try {
      const result = action.type === 'verify' ? null : await requireDesktopApi().app.workspaceRuntime.manage(action, percent => progress.value = percent)
      if (result?.status === 'canceled')
        return result
      const snapshot = await refreshRuntime()
      if (result?.status === 'failed')
        return result
      const entry = snapshot?.entries.find(item => item.target === action.target)
      if (!entry || entry.status === 'unavailable')
        return { status: 'failed', reason: 'cache' }
      if (action.type === 'clear' && (entry.archiveDigest === action.archiveDigest || snapshot?.previous?.some(item => item.archiveDigest === action.archiveDigest)))
        return { status: 'failed', reason: 'cache' }
      if (action.type !== 'clear' && entry.status !== 'verified')
        return { status: 'failed', reason: 'verification' }
      return { status: 'done' }
    }
    catch {
      await refreshRuntime()
      return { status: 'failed', reason: 'cache' }
    }
    finally {
      operation.value = null
      progress.value = undefined
    }
  }

  async function prepare(distribution: WslDistribution, local: boolean): Promise<Preparation> {
    const { id, name } = distribution
    const previous = preparing.value
    if (disposed || !wslSupported || listing.value || operation.value || !distributions.value.some(item => item.id === id && item.name === name)
      || (previous && (!local || previous.local || previous.id !== id))) {
      return { status: 'canceled' }
    }
    const wsl = requireDesktopApi().app.wsl
    const current = { id, local, result: (local ? wsl.installLocal(id) : wsl.prepare(id)).catch((): Preparation => ({ status: 'failed', reason: 'distribution' })) }
    preparing.value = current
    try {
      let result = await current.result
      if (result.status === 'canceled' && previous)
        result = await previous.result
      if (result.status === 'canceled' || current !== preparing.value || disposed)
        return { status: 'canceled' }
      await refreshRuntime()
      if (current !== preparing.value || disposed)
        return { status: 'canceled' }
      const prepared = result.status === 'ready' ? { version: result.version, target: result.target } : undefined
      distributions.value = distributions.value.map(item => item.id === id ? { ...item, prepared } : item)
      return result
    }
    finally {
      if (current === preparing.value)
        preparing.value = null
    }
  }

  return { wslSupported, distributions, listing, listFailed, ready, preparing, cache, packages, runtimeReady, inspecting, busy, operation, progress, prepare, manage, refresh, refreshRuntime, refreshWsl }
}

export type WorkspaceConnections = ReturnType<typeof useWorkspaceConnections>
