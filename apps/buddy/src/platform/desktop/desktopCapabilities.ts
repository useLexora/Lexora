import type { DesktopAppInfo, LexoraDesktopApi } from '@buddy-electron/shared/desktopApi'
import { buddyCapabilitiesSchema } from '@buddy-shared/platform'

const snapshots = new WeakMap<LexoraDesktopApi, Promise<DesktopAppInfo>>()

export function loadDesktopAppInfo(api = window.lexoraDesktop): Promise<DesktopAppInfo> {
  if (!api)
    return Promise.reject(new Error('Lexora Buddy Desktop API is unavailable'))
  const cached = snapshots.get(api)
  if (cached)
    return cached
  const loading = api.app.getInfo().then(info => ({ ...info, capabilities: buddyCapabilitiesSchema.parse(info.capabilities) })).catch((error) => {
    snapshots.delete(api)
    throw error
  })
  snapshots.set(api, loading)
  return loading
}
