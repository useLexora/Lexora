import type { DesktopPlatform } from '@buddy-electron/shared/desktopApi'
import type { PairedDevice, PrivateNetworkManagementApi, PrivateNetworkStatus } from '@buddy-shared/privateNetwork/management'
import type { LocalSpace } from '@buddy-shared/spaces/spaceApi'
import type { DeviceTerminalTarget } from '@buddy-shared/terminal/desktopTerminal'
import type { Ref, VNodeChild } from 'vue'
import type { ConnectionMapState } from './model/connectionLayout'
import type { ConnectionSpaceTarget } from './model/connectionNodeMenu'
import { createInjectionState } from '@vueuse/core'
import { computed, shallowRef, watch } from 'vue'
import { contentWindows } from '@/platform/desktop/contentWindows'
import { useSshHosts } from './state/useSshHosts'
import { useWorkspaceConnections } from './state/useWorkspaceConnections'

export type ConnectionTerminalOutcome = 'opened' | 'passwordRequired' | 'wslRuntime' | 'failed'

export interface ConnectionDeviceActions {
  spaces: Readonly<Ref<readonly LocalSpace[]>>
  openTerminal: (request: { target: DeviceTerminalTarget, title: string }) => Promise<ConnectionTerminalOutcome>
  openTaskWindow: (spaceId: string | null) => Promise<boolean>
  createSpaceForTask: (target: ConnectionSpaceTarget) => void
  renderSpaceIcon?: (space: LocalSpace) => VNodeChild
}

interface ConnectionsOptions {
  api: PrivateNetworkManagementApi
  ready: Readonly<Ref<boolean>>
  hostName: Readonly<Ref<string>>
  platform: Readonly<Ref<DesktopPlatform>>
  actions: ConnectionDeviceActions
}

const [useProvideConnections, injectConnections] = createInjectionState((options: ConnectionsOptions) => {
  const ssh = useSshHosts()
  const workspace = useWorkspaceConnections()
  const mapState: ConnectionMapState = { positions: new Map() }
  const devices = shallowRef<PairedDevice[]>([])
  const devicesUnavailable = shallowRef(false)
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
    if (request !== revision)
      return
    if (!result && (status.value || devices.value.length))
      devicesUnavailable.value = true
    status.value = result
  }

  const busy = shallowRef(false)
  const account = computed(() => status.value?.cloudAccount)
  const authorization = computed(() => status.value?.cloudAuthorization)

  async function act(action: 'cloudLogin' | 'cancelCloudLogin' | 'cloudLogout') {
    if (busy.value || !options.ready.value)
      return
    busy.value = true
    try {
      return await options.api[action]({})
    }
    finally {
      await refreshStatus()
      busy.value = false
    }
  }

  async function verify() {
    await options.api.refreshCloudAccount({}).catch(() => {})
    await refreshStatus()
  }

  watch(status, (current, previous, onCleanup) => {
    if (previous?.cloudAuthorization === 'pending' && current?.cloudAccount)
      contentWindows.focus('main')
    if (!current?.cloudAccount && current?.cloudAuthorization !== 'pending')
      return
    const delay = current.cloudAccount ? Math.min(2_147_483_647, Math.max(1000, Date.parse(current.cloudAccount.expiresAt) - Date.now())) : 1000
    const timer = window.setTimeout(refreshStatus, delay)
    onCleanup(() => window.clearTimeout(timer))
  })
  watch(options.ready, refreshStatus, { immediate: true, flush: 'sync' })
  const cloud = { account, authorization, busy, act, verify, ready: options.ready }
  return { ...options, ssh, workspace, mapState, devices, devicesUnavailable, status, incomingAllowed, refreshStatus, applyStatus, cloud }
})

export { useProvideConnections }

export function useConnections() {
  const context = injectConnections()
  if (!context)
    throw new Error('Connections context is unavailable')
  return context
}

export function useCloudAccount() {
  return useConnections().cloud
}
