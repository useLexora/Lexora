import type { PrivateNetworkChannels } from '@buddy-shared/privateNetwork/management'
import { desktopVersionSchema } from '@buddy-electron/shared/desktopUpdates'
import { REPOSITORY_URL } from '@buddy-electron/shared/productLinks'
import { useIntervalFn } from '@vueuse/core'
import { useMessage } from 'naive-ui'
import { computed, onScopeDispose, shallowRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { requireDesktopApi } from '@/platform/desktop/desktopApi'
import { loadDesktopAppInfo } from '@/platform/desktop/desktopCapabilities'
import { useDesktopUi } from '@/shared/ui/desktopUiContext'
import { useConnections } from '../connectionsContext'

export function useIncomingConnections() {
  const { language } = useDesktopUi()
  const { t } = useBuddyI18n(language)
  const { api, status, ready, devices, devicesUnavailable, applyStatus, refreshStatus } = useConnections()
  const message = useMessage()
  const loaded = shallowRef(false)
  const busy = shallowRef(false)
  const unavailable = computed(() => devicesUnavailable.value || !ready.value || (loaded.value && !status.value))
  const disabled = computed(() => busy.value || !ready.value || !status.value)
  const revokeDisabled = computed(() => disabled.value || unavailable.value || !loaded.value)
  const accepting = computed(() => !unavailable.value && !!status.value?.enabled && (status.value.state === 'listening' || status.value.relay?.state === 'online'))
  let disposed = false
  let revision = 0
  let refreshing = false

  async function readDevices(request: number) {
    const previous = devices.value
    try {
      const paired = await api.devices({})
      // A revocation started on a previous visit may have invalidated this read.
      if (request !== revision || devices.value !== previous)
        return
      devices.value = paired.filter(device => device.state === 'active' || device.state === 'pending')
      return true
    }
    catch {
      if (request === revision)
        devicesUnavailable.value = true
    }
    finally {
      if (request === revision)
        loaded.value = true
    }
  }

  async function refresh(force = false) {
    if (!ready.value || disposed || (!force && (busy.value || refreshing)))
      return
    const request = ++revision
    refreshing = true
    try {
      const [, updated] = await Promise.all([refreshStatus(), readDevices(request)])
      if (request === revision && updated)
        devicesUnavailable.value = !status.value
    }
    finally {
      if (request === revision)
        refreshing = false
    }
  }

  async function act(operation: () => Promise<unknown>) {
    if (busy.value || disposed || !ready.value)
      return false
    const request = ++revision
    busy.value = true
    try {
      await operation()
      return request === revision
    }
    catch {
      if (request === revision)
        message.error(t('desktop.settings.devices.failed'))
      return false
    }
    finally {
      if (request === revision)
        await refresh(true)
      busy.value = false
    }
  }

  function revoke(deviceId: string) {
    if (revokeDisabled.value || !devices.value.some(device => device.deviceId === deviceId))
      return
    return act(async () => {
      await api.revoke({ deviceId })
      devices.value = devices.value.filter(device => device.deviceId !== deviceId)
    })
  }

  function resetIdentity(operation: () => Promise<unknown>) {
    return act(async () => {
      try {
        await operation()
      }
      finally {
        // Reset revokes all grants before it attempts to rebuild the TLS identity.
        devices.value = []
      }
    })
  }

  function configure(enabled: boolean, channels?: PrivateNetworkChannels) {
    return act(async () => {
      const request = revision
      const result = await api.configure({ enabled, channels })
      if (request === revision)
        applyStatus(result)
    })
  }

  function setChannel(channel: keyof PrivateNetworkChannels, value: boolean) {
    const current = status.value
    if (!current || disabled.value)
      return
    return configure(current.enabled, { ...current.channels, [channel]: value })
  }

  const openingRelease = shallowRef(false)
  async function openMobileRelease() {
    if (openingRelease.value)
      return
    openingRelease.value = true
    try {
      const desktop = requireDesktopApi()
      const { version } = await loadDesktopAppInfo(desktop)
      await desktop.app.openReleasePage(`${REPOSITORY_URL}/releases/tag/v${desktopVersionSchema.parse(version)}`)
    }
    catch {
      if (!disposed)
        message.error(t('desktop.command.failed'))
    }
    finally { openingRelease.value = false }
  }

  watch(ready, (value) => {
    revision++
    if (value)
      void refresh(true)
    else loaded.value = true
  }, { immediate: true, flush: 'sync' })
  useIntervalFn(() => refresh(), 5000)
  onScopeDispose(() => {
    disposed = true
    revision++
  })
  return { status, devices, loaded, busy, disabled, revokeDisabled, accepting, unavailable, refresh, act, revoke, resetIdentity, configure, setChannel, openingRelease, openMobileRelease }
}

export type IncomingConnections = ReturnType<typeof useIncomingConnections>
