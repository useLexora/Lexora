import type { DeliveryApi, DeliveryChangeKind } from '@buddy-shared/delivery/deliveryApi'
import type { MessageChannelSnapshot } from '@buddy-shared/messageChannels/messageChannelApi'
import { onActivated, onDeactivated, onMounted, onScopeDispose, shallowRef } from 'vue'
import { requireDesktopApi } from '@/platform/desktop/desktopApi'

export function useDeliveryResource<Page, View>(
  kind: DeliveryChangeKind,
  read: (api: DeliveryApi) => Promise<Page>,
  project: (page: Page, channels: MessageChannelSnapshot | null) => View,
  needsChannels?: (page: Page) => boolean,
) {
  const data = shallowRef<View | null>(null)
  const loading = shallowRef(false)
  const failed = shallowRef(false)
  const pending = shallowRef(false)
  let active = false
  let generation = 0
  let request = 0
  let unsubscribeDelivery: (() => void) | undefined
  let unsubscribeChannels: (() => void) | undefined

  // Keep only the active page and channel metadata. Invalidating either does not re-read the other.
  let page: Promise<Page> | undefined
  let channels: Promise<MessageChannelSnapshot | null> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let dirty = false

  function changed(change: DeliveryChangeKind) {
    if (kind !== change || !active || pending.value)
      return
    page = undefined
    if (loading.value) {
      dirty = true
      return
    }
    if (kind === 'rules')
      void load()
    else
      timer ??= setTimeout(load, 80)
  }

  function refresh() {
    page = undefined
    channels = undefined
    return load()
  }

  async function load() {
    clearTimeout(timer)
    timer = undefined
    dirty = false
    if (!active || pending.value)
      return
    const current = ++request
    loading.value = true
    try {
      const source = requireDesktopApi().localChat
      unsubscribeDelivery ??= source.delivery.onChanged(changed)
      unsubscribeChannels ??= source.messageChannels.onChanged(() => {
        channels = undefined
        void load()
      })
      page ??= read(source.delivery)
      const snapshot = () => channels ??= source.messageChannels.list().catch(() => null)
      const [items, metadata] = await Promise.all([
        page,
        needsChannels ? page.then(items => current === request && needsChannels(items) ? snapshot() : null) : snapshot(),
      ])
      if (current === request) {
        data.value = project(items, metadata)
        failed.value = false
      }
    }
    catch {
      if (current === request)
        failed.value = true
    }
    finally {
      if (current === request) {
        loading.value = false
        if (dirty)
          changed(kind)
      }
    }
  }

  async function mutate(action: (api: DeliveryApi) => Promise<unknown>) {
    if (!active || pending.value || loading.value || failed.value)
      return
    const current = generation
    pending.value = true
    try {
      await action(requireDesktopApi().localChat.delivery)
      if (current === generation)
        return 'saved'
    }
    catch {
      if (current === generation)
        return 'failed'
    }
    finally {
      if (current === generation) {
        pending.value = false
        void refresh()
      }
    }
  }

  function activate() {
    if (active)
      return
    active = true
    void refresh()
  }

  function stop() {
    active = false
    request++
    generation++
    clearTimeout(timer)
    timer = undefined
    page = undefined
    channels = undefined
    loading.value = false
    unsubscribeDelivery?.()
    unsubscribeChannels?.()
    unsubscribeDelivery = unsubscribeChannels = undefined
    pending.value = false
    data.value = null
  }

  onMounted(activate)
  onActivated(activate)
  onDeactivated(stop)
  onScopeDispose(stop)
  return { data, failed, loading, pending, refresh, mutate }
}
