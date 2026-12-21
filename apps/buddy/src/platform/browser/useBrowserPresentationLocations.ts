import type { DesktopBrowserApi } from '@buddy-electron/shared/desktopApi'
import { onScopeDispose, shallowReactive, shallowRef } from 'vue'

type PresentationApi = Pick<DesktopBrowserApi, 'listDetachedSessions' | 'onPresentationLocationsChanged' | 'movePresentation'>
export type BrowserPresentationLocation = 'loading' | 'error' | 'main' | 'window'
export type BrowserPresentationLocations = ReturnType<typeof useBrowserPresentationLocations>

export function useBrowserPresentationLocations(api: PresentationApi, invalidateLayout: () => void) {
  const snapshot = shallowRef<ReadonlySet<string> | 'loading' | 'error'>('loading')
  const moving = shallowReactive(new Set<string>())
  let revision = 0
  let disposed = false
  let latest: Promise<void>

  function location(sessionId: string): BrowserPresentationLocation {
    const current = snapshot.value
    return typeof current === 'string' ? current : current.has(sessionId) ? 'window' : 'main'
  }

  async function read(version: number): Promise<void> {
    const ids = await api.listDetachedSessions().catch(() => null)
    if (disposed)
      return
    if (version !== revision)
      return latest
    snapshot.value = ids ? new Set(ids) : 'error'
    invalidateLayout()
  }

  function refresh(): Promise<void> {
    latest = read(++revision)
    return latest
  }

  const stop = api.onPresentationLocationsChanged(refresh)
  void refresh()
  onScopeDispose(() => {
    disposed = true
    revision++
    stop()
  })

  async function move(input: Parameters<PresentationApi['movePresentation']>[0]) {
    const { sessionId, destination } = input
    if (disposed || moving.has(sessionId) || location(sessionId) !== (destination === 'window' ? 'main' : 'window'))
      return
    moving.add(sessionId)
    try {
      await api.movePresentation(input)
    }
    finally {
      if (!disposed && destination !== 'focus' && location(sessionId) !== destination)
        await refresh()
      moving.delete(sessionId)
    }
  }

  return { location, refresh, move, isMoving: (sessionId: string) => moving.has(sessionId) }
}
