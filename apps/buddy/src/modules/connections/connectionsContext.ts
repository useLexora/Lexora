import type { DesktopPlatform } from '@buddy-electron/shared/desktopApi'
import type { PrivateNetworkManagementApi, PrivateNetworkStatus } from '@buddy-shared/privateNetwork/management'
import type { Ref } from 'vue'
import { createInjectionState } from '@vueuse/core'
import { computed, shallowRef, watch } from 'vue'
import { useSshHosts } from './state/useSshHosts'

interface ConnectionsOptions {
  api: PrivateNetworkManagementApi
  ready: Readonly<Ref<boolean>>
  hostName: Readonly<Ref<string>>
  platform: Readonly<Ref<DesktopPlatform>>
}

const [useProvideConnections, injectConnections] = createInjectionState((options: ConnectionsOptions) => {
  const ssh = useSshHosts()
  const status = shallowRef<PrivateNetworkStatus | null>(null)
  const incomingAllowed = computed(() => status.value?.enabled === true)
  let revision = 0

  function applyStatus(value: PrivateNetworkStatus | null) {
    revision++
    status.value = value
  }

  async function refreshStatus() {
    const request = ++revision
    const result = options.ready.value ? await options.api.status({}).catch(() => null) : null
    if (request === revision)
      status.value = result
  }

  watch(options.ready, refreshStatus, { immediate: true })
  return { ...options, ssh, status, incomingAllowed, refreshStatus, applyStatus }
})

export { useProvideConnections }

export function useConnections() {
  const context = injectConnections()
  if (!context)
    throw new Error('Connections context is unavailable')
  return context
}
