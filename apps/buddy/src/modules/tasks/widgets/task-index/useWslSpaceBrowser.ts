import type { WslDistribution } from '@buddy-shared/releases/workspaceRuntime'
import type { WslConnectionError, WslDirectoryPage, WslWorkspace } from '@buddy-shared/spaces/wslWorkspace'
import { wslParentPath, wslWorkspaceSchema } from '@buddy-shared/spaces/wslWorkspace'
import { onScopeDispose, shallowRef, toRaw } from 'vue'

const preferenceKey = 'lexora.spaces.lastWsl'
export function lastWslLocation(): { workspace: WslWorkspace, directory: string } | null {
  try {
    const value = JSON.parse(localStorage.getItem(preferenceKey) ?? 'null')
    const target = wslWorkspaceSchema.safeParse(value?.workspace)
    return target.success && typeof value.directory === 'string' ? { workspace: target.data, directory: value.directory } : null
  }
  catch { return null }
}

export function rememberSpaceLocation(workspace?: WslWorkspace, directory?: string) {
  if (workspace && directory)
    localStorage.setItem(preferenceKey, JSON.stringify({ workspace, directory: wslParentPath(directory) }))
  else
    localStorage.removeItem(preferenceKey)
}

export function useWslSpaceLocations() {
  const supported = window.lexoraDesktop?.app.wsl?.supported === true
  const distributions = shallowRef<WslDistribution[]>([])
  const distribution = shallowRef('')
  const loading = shallowRef(false)
  const issue = shallowRef<'empty' | 'list' | 'distribution' | 'replaced' | null>(null)
  let generation = 0

  function reset() {
    generation++
    distributions.value = []
    distribution.value = ''
    issue.value = null
    loading.value = false
  }

  async function load(expected?: WslWorkspace, name?: string) {
    reset()
    const token = generation
    loading.value = true
    try {
      const items = await window.lexoraDesktop!.app.wsl.listDistributions()
      if (token !== generation)
        return
      distributions.value = items
      const id = name ? items.find(item => item.name.toLowerCase() === name.toLowerCase())?.id : expected?.distributionId ?? items[0]?.id
      if (id && items.some(item => item.id === id))
        distribution.value = id
      else
        issue.value = !items.length ? 'empty' : expected && items.some(item => item.name === expected.distributionName) ? 'replaced' : 'distribution'
    }
    catch {
      if (token === generation)
        issue.value = 'list'
    }
    finally {
      if (token === generation)
        loading.value = false
    }
  }
  onScopeDispose(reset)
  return { supported, distributions, distribution, loading, issue, reset, load }
}

export function useWslSpaceBrowser() {
  const page = shallowRef<WslDirectoryPage | null>(null)
  const busy = shallowRef(false)
  const slow = shallowRef(false)
  const choosingPackage = shallowRef(false)
  const error = shallowRef<WslConnectionError | null>(null)
  let generation = 0
  let timer: ReturnType<typeof setTimeout> | undefined

  async function browse(distributionId: string, expected: WslWorkspace | undefined, path: string, more = false, fromFile = false) {
    const token = ++generation
    const current = page.value
    const wasBrowsing = busy.value
    choosingPackage.value = fromFile
    if (current?.workspace.distributionId !== distributionId)
      page.value = null
    busy.value = true
    slow.value = false
    if (!fromFile)
      error.value = null
    clearTimeout(timer)
    timer = setTimeout(() => {
      slow.value = true
    }, 350)
    try {
      const wsl = window.lexoraDesktop!.app.wsl
      if (fromFile) {
        const prepared = await wsl.installLocal(distributionId)
        if (token !== generation)
          return
        if (prepared.status === 'failed') {
          error.value = prepared.reason
          return
        }
        if (prepared.status === 'canceled' && !wasBrowsing)
          return 'canceled' as const
        error.value = null
      }
      const result = await wsl.browse({ distributionId, expected: toRaw(expected), path, offset: more ? current?.nextOffset ?? 0 : 0 })
      if (token !== generation)
        return
      if (result.status === 'failed') {
        error.value = result.reason
        return
      }
      const next = result.page
      page.value = more && current?.path === next.path
        ? { ...next, directories: [...new Set([...current.directories, ...next.directories])] }
        : next
      return next
    }
    catch {
      if (token === generation)
        error.value = 'distribution'
    }
    finally {
      if (token === generation) {
        clearTimeout(timer)
        choosingPackage.value = false
        busy.value = false
        slow.value = false
      }
    }
  }
  onScopeDispose(() => {
    generation++
    clearTimeout(timer)
  })
  return { page, busy, slow, choosingPackage, error, browse }
}
