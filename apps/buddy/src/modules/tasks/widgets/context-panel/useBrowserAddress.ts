import type { DesktopBrowserState } from '@buddy-electron/shared/desktopApi'
import type { DeepReadonly, Ref } from 'vue'
import { readonly, shallowRef, watch } from 'vue'
import { browserHtmlPath, isLocalBrowserAddress, normalizeBrowserAddress } from './browserAddress'

export function useBrowserAddress(
  state: Readonly<Ref<DeepReadonly<DesktopBrowserState> | null>>,
  navigate: (url: string) => Promise<boolean>,
  local?: { open: (sessionId: string, path: string) => Promise<boolean>, invalid: () => void },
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
    if (!state.value)
      return false
    if (local && isLocalBrowserAddress(address.value)) {
      const path = browserHtmlPath(address.value)
      if (!path) {
        local.invalid()
        return false
      }
      editing = false
      const sessionId = state.value.sessionId
      const opened = await local.open(sessionId, path)
      if (!editing && state.value?.sessionId === sessionId) {
        const url = state.value.pendingUrl ?? state.value.url
        address.value = url === 'about:blank' ? '' : url
      }
      return opened
    }
    const url = normalizeBrowserAddress(address.value)
    if (!url) {
      local?.invalid()
      return false
    }
    editing = false
    address.value = url
    return navigate(url)
  }

  return { address: readonly(address), openAddress, updateAddress }
}
