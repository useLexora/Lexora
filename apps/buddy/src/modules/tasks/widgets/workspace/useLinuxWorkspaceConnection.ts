import type { LinuxConnectionError, LinuxWorkspace } from '@buddy-shared/spaces/linuxWorkspace'
import type { LocalSpace } from '@buddy-shared/spaces/spaceApi'
import { linuxWorkspaceKey, linuxWorkspaceOf } from '@buddy-shared/spaces/linuxWorkspace'
import { computed, onScopeDispose, shallowRef, watch } from 'vue'
import { requireDesktopApi } from '@/platform/desktop/desktopApi'
import { linuxTarget } from '../space/spaceLocationHints'

async function checkBinding(expected: LinuxWorkspace, path?: string): Promise<LinuxConnectionError | null> {
  if (!path)
    return 'directory'
  const { ssh, wsl } = requireDesktopApi().app
  if ('alias' in expected)
    return ssh.checkBinding({ expected, path })
  return wsl?.supported ? wsl.checkBinding({ expected, path }) : 'distribution'
}

export function useLinuxWorkspaceConnection(space: () => LocalSpace | null | undefined, active: () => boolean) {
  const binding = computed(() => linuxWorkspaceOf(space()))
  const target = computed(() => binding.value && linuxTarget(binding.value))
  const connectionError = shallowRef<LinuxConnectionError | null>(null)
  const checking = shallowRef(false)
  const showBinding = shallowRef(false)
  const requestPassword = shallowRef(false)
  let inFlight: Promise<boolean> | undefined
  let generation = 0
  function checkWorkspace(): Promise<boolean> {
    const expected = binding.value
    if (!expected || !active())
      return Promise.resolve(true)
    if (inFlight)
      return inFlight
    const token = generation
    checking.value = true
    inFlight = checkBinding({ ...expected }, space()?.primaryDirectory?.root).catch((): LinuxConnectionError => 'alias' in expected ? 'connection' : 'distribution').then((reason) => {
      if (generation !== token)
        return false
      connectionError.value = reason
      requestPassword.value = reason === 'passwordRequired'
      if (reason !== 'identity' && reason !== 'replaced')
        showBinding.value = false
      return reason === null
    }).finally(() => {
      if (generation === token) {
        checking.value = false
        inFlight = undefined
      }
    })
    return inFlight
  }
  function refreshBinding() {
    if (target.value?.kind === 'wsl')
      void checkWorkspace()
  }
  watch([() => space()?.id, () => space()?.primaryDirectory?.revision, () => space()?.primaryDirectory?.root, () => binding.value && linuxWorkspaceKey(binding.value), active], () => {
    generation++
    inFlight = undefined
    checking.value = false
    connectionError.value = null
    requestPassword.value = false
    showBinding.value = false
    refreshBinding()
  }, { immediate: true, flush: 'sync' })
  window.addEventListener('focus', refreshBinding)
  onScopeDispose(() => {
    generation++
    window.removeEventListener('focus', refreshBinding)
  })
  return { connectionError, binding, target, checking, showBinding, checkWorkspace, requestPassword }
}
