import type { PairedDevice, PrivateNetworkChannels } from '@buddy-shared/privateNetwork/management'
import { desktopVersionSchema } from '@buddy-electron/shared/desktopUpdates'
import { REPOSITORY_URL } from '@buddy-electron/shared/productLinks'
import { useIntervalFn } from '@vueuse/core'
import { useMessage } from 'naive-ui'
import { computed, onScopeDispose, shallowRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { contentWindows } from '@/platform/desktop/contentWindows'
import { requireDesktopApi } from '@/platform/desktop/desktopApi'
import { loadDesktopAppInfo } from '@/platform/desktop/desktopCapabilities'
import { useDesktopUi } from '@/shared/ui/desktopUiContext'
import { useConnections } from '../connectionsContext'

export function useIncomingConnections() {
  const { language } = useDesktopUi()
  const { t } = useBuddyI18n(language)
  const { api, status, ready, applyStatus, refreshStatus } = useConnections()
  const message = useMessage()
  const devices = shallowRef<PairedDevice[]>([])
  const busy = shallowRef(false)
  const unavailable = shallowRef(false)
  const disabled = computed(() => busy.value || !ready.value || !status.value)
  const accepting = computed(() => !!status.value?.enabled && (status.value.state === 'listening' || status.value.relay?.state === 'online'))
  let disposed = false
  let revision = 0
  let refreshing = false

  async function refresh(force = false) {
    if (!ready.value || disposed || (!force && (busy.value || refreshing)))
      return
    const request = ++revision
    refreshing = true
    try {
      const [, paired] = await Promise.all([refreshStatus(), api.devices({})])
      if (request !== revision)
        return
      devices.value = paired.filter(device => device.state === 'active' || device.state === 'pending')
      unavailable.value = !status.value
    }
    catch {
      if (request === revision)
        unavailable.value = true
    }
    finally {
      if (request === revision)
        refreshing = false
    }
  }

  async function act(operation: () => Promise<unknown>) {
    if (busy.value || disposed)
      return false
    revision++
    busy.value = true
    try {
      await operation()
      return true
    }
    catch {
      if (!disposed)
        message.error(t('desktop.settings.devices.failed'))
      return false
    }
    finally {
      await refresh(true)
      busy.value = false
    }
  }

  function configure(enabled: boolean, channels?: PrivateNetworkChannels) {
    return act(async () => applyStatus(await api.configure({ enabled, channels })))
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

  watch(status, (current, previous) => {
    if (previous?.relayAuthorization === 'pending' && current?.relayAuthorization === null && current.enabled && current.channels.relay && current.relay && current.relay.state !== 'expired')
      contentWindows.focus('main')
  })
  watch(ready, (value) => {
    revision++
    if (value)
      void refresh(true)
    else unavailable.value = true
  }, { immediate: true })
  useIntervalFn(() => refresh(), computed(() => status.value?.relayAuthorization === 'pending' ? 1000 : 5000))
  onScopeDispose(() => {
    disposed = true
    revision++
  })
  return { status, devices, busy, disabled, accepting, unavailable, refresh, act, configure, setChannel, openingRelease, openMobileRelease }
}

export type IncomingConnections = ReturnType<typeof useIncomingConnections>
