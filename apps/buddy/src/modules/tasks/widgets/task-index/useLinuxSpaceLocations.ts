import type { LinuxWorkspace, WslWorkspace } from '@buddy-shared/spaces/linuxWorkspace'
import type { LinuxTarget } from '../space/spaceLocationHints'
import type { BuddyI18nKey } from '@/i18n/buddyI18n'
import { linuxParentPath, wslWorkspaceSchema } from '@buddy-shared/spaces/linuxWorkspace'
import { computed, onScopeDispose, shallowRef } from 'vue'
import { requireDesktopApi } from '@/platform/desktop/desktopApi'
import { setSshHostNames } from '@/platform/desktop/sshHostNames'
import { linuxTarget } from '../space/spaceLocationHints'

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
    localStorage.setItem(preferenceKey, JSON.stringify({ workspace, directory: linuxParentPath(directory) }))
  else
    localStorage.removeItem(preferenceKey)
}

export function useLinuxSpaceLocations() {
  const wslSupported = window.lexoraDesktop?.app.wsl?.supported === true
  const targets = shallowRef<LinuxTarget[]>([])
  const targetId = shallowRef('')
  const target = computed(() => targets.value.find(item => item.id === targetId.value))
  const loading = shallowRef(false)
  const issue = shallowRef<BuddyI18nKey>()
  let generation = 0

  function reset() {
    generation++
    targets.value = []
    targetId.value = ''
    issue.value = undefined
    loading.value = false
  }

  async function load(kind: LinuxTarget['kind'], expected?: LinuxWorkspace, name?: string, preferred?: LinuxTarget) {
    reset()
    const token = generation
    loading.value = true
    const binding = expected && linuxTarget(expected)
    try {
      const { ssh, wsl } = requireDesktopApi().app
      if (kind === 'ssh') {
        const hosts = await ssh.listHosts()
        if (token !== generation)
          return
        setSshHostNames(hosts)
        targets.value = hosts.filter(host => host.available && host.enabled).map(({ alias, name, binding }) => ({ kind, id: alias, name: name ?? alias, binding }))
        const requested = binding ?? preferred
        const host = requested && hosts.find(host => host.alias === requested.id)
        if (requested && !host?.available)
          issue.value = 'desktop.ssh.missing'
        else if (requested && !host?.enabled)
          issue.value = 'desktop.ssh.error.disabled'
        else if (requested?.binding && host?.binding !== requested.binding)
          issue.value = 'desktop.ssh.error.replaced'
        else if (!targets.value.length)
          issue.value = 'desktop.ssh.noEnabledHosts'
        else
          targetId.value = requested?.id ?? targets.value[0]!.id
        return
      }
      const items = await wsl.listDistributions()
      if (token !== generation)
        return
      targets.value = items.map(item => ({ ...item, kind }))
      const id = name ? items.find(item => item.name.toLowerCase() === name.toLowerCase())?.id : binding?.id ?? preferred?.id ?? items[0]?.id
      if (id && items.some(item => item.id === id))
        targetId.value = id
      else
        issue.value = !items.length ? 'desktop.wsl.empty' : binding && items.some(item => item.name === binding.name) ? 'desktop.wsl.error.replaced' : 'desktop.wsl.error.distribution'
    }
    catch {
      if (token === generation)
        issue.value = kind === 'ssh' ? 'desktop.ssh.listFailed' : 'desktop.wsl.listFailed'
    }
    finally {
      if (token === generation)
        loading.value = false
    }
  }
  onScopeDispose(reset)
  return { wslSupported, targets, targetId, target, loading, issue, reset, load }
}
