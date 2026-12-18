import type { DesktopBrowserState } from '@buddy-electron/shared/desktopApi'
import type { DeepReadonly, Ref } from 'vue'
import { readonly, shallowRef, watch } from 'vue'
import { normalizeBrowserAddress } from './browserAddress'

export function useBrowserAddress(
  state: Readonly<Ref<DeepReadonly<DesktopBrowserState> | null>>,
  navigate: (url: string) => Promise<boolean>,
) {
  const address = shallowRef('')
  let editing = false
  watch([() => state.value?.sessionId, () => state.value?.pageId, () => state.value?.pendingUrl ?? state.value?.url], ([sessionId, pageId, url], previous) => {
    if (sessionId !== previous?.[0] || pageId !== previous?.[1])
      editing = false
    if (!editing)
      address.value = url && url !== 'about:blank' ? url : ''
  }, { immediate: true, flush: 'sync' })

  function updateAddress(value: string) {
    editing = true
    address.value = value
  }

  async function openAddress() {
    const url = normalizeBrowserAddress(address.value)
    if (!url || !state.value)
      return false
    editing = false
    address.value = url
    return navigate(url)
  }

  return { address: readonly(address), openAddress, updateAddress }
}
