// @vitest-environment jsdom
import type { DesktopBrowserApi, DesktopBrowserState } from '@buddy-electron/shared/desktopApi'
import type { BrowserPickResult } from '@buddy-shared/browser/browserSelection'
import type { DesktopBrowserGuestSurfaceHost } from '@/platform/browser/browserGuestSurface'
import { browserQuote } from '@buddy-shared/browser/__tests__/browserSelectionFixture'
import { createBuddyUserContent } from '@buddy-shared/conversation/buddyUserContent'
import { deferred } from '@buddy-tests/deferred'
import { NMessageProvider } from 'naive-ui'
import { expect, it, vi } from 'vitest'
import { createApp, h, nextTick, provide } from 'vue'
import { useBrowserPresentationLocations } from '@/platform/browser/useBrowserPresentationLocations'
import { WorkbenchSelectionReferences, workbenchSelectionReferencesKey } from '@/shared/ui/selection/workbenchSelectionReferences'
import DesktopBrowserContextSurface from '../DesktopBrowserContextSurface.vue'

it('replaces the working page with a window anchor, cancels the old pick, and restores controls without reloading', async () => {
  const state: DesktopBrowserState = {
    sessionId: 'session',
    pageId: 'page',
    conversationId: null,
    zoomFactor: 1,
    documentVersion: 1,
    canGoBack: false,
    canGoForward: false,
    controlEpoch: 0,
    controller: 'human',
    error: null,
    profileMode: 'default',
    security: { kind: 'secure', origin: 'https://example.com' },
    status: 'ready',
    title: 'Example',
    url: 'https://example.com/',
    visible: true,
  }
  let detached: string[] = []
  let changed!: () => void
  const pick = deferred<BrowserPickResult>()
  const api = {
    ensureSession: vi.fn(async () => state),
    pickElement: () => pick.promise,
    cancelElementPick: vi.fn(async () => {}),
    listDetachedSessions: async () => detached,
    onPresentationLocationsChanged(listener: () => void) {
      changed = listener
      return () => {}
    },
    movePresentation: vi.fn<DesktopBrowserApi['movePresentation']>().mockResolvedValue(undefined),
  }
  const write = vi.fn()
  const references = new WorkbenchSelectionReferences({ targets: () => [{
    id: 'task',
    label: 'Task',
    identity: 'draft',
    scope: 'task',
    read: () => createBuddyUserContent(''),
    write,
  }] })
  references.registerProvider('browser', { captureSource: () => ({ identity: 'page', owner: 'task' }) })
  const root = document.createElement('div')
  const button = (id: string) => root.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)
  const app = createApp({ setup() {
    provide(workbenchSelectionReferencesKey, references)
    const guestHost: DesktopBrowserGuestSurfaceHost = {
      presentations: useBrowserPresentationLocations(api, () => {}),
      show(_, surface) { surface.onPresented() },
      hide() {},
    }
    return () => h(NMessageProvider, null, { default: () => h(DesktopBrowserContextSurface, {
      api: api as unknown as DesktopBrowserApi,
      tab: { kind: 'browser', scope: 'independent', id: 'tab', conversationId: null, browserKey: 'key' },
      guestHost,
      state,
      language: 'zh-CN',
      visible: true,
      updateState() {},
      sessionReady() {},
    }) })
  } })
  app.mount(root)
  try {
    await vi.waitFor(() => expect(button('browser-pick-element')?.disabled).toBe(false))
    button('browser-pick-element')!.click()
    detached = ['session']
    changed()
    await vi.waitFor(() => expect(button('browser-detached-anchor')?.textContent).toContain('Example'))
    expect(button('browser-address')).toBeNull()
    expect(button('browser-guest-surface')).toBeNull()
    expect(button('browser-pick-element')).toBeNull()
    expect(api.cancelElementPick).toHaveBeenCalledOnce()
    pick.resolve({ status: 'selected', text: browserQuote.text, source: browserQuote.source, element: browserQuote.element, anchor: { x: 0.5, y: 0.5 } })
    await pick.promise
    expect(write).not.toHaveBeenCalled()
    button('browser-focus-window')!.click()
    await nextTick()
    expect(api.movePresentation).toHaveBeenCalledWith({ sessionId: 'session', pageId: 'page', destination: 'focus' })
    detached = []
    changed()
    await vi.waitFor(() => expect(button('browser-address')).not.toBeNull())
    expect(button('browser-detached-anchor')).toBeNull()
    expect(api.ensureSession).toHaveBeenCalledOnce()
  }
  finally {
    app.unmount()
    references.dispose()
  }
})
