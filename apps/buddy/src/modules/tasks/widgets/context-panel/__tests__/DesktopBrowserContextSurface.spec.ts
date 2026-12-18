// @vitest-environment jsdom
import type { DesktopBrowserApi, DesktopBrowserState } from '@buddy-electron/shared/desktopApi'
import type { BrowserDownload } from '@buddy-shared/browser/browserDownloads'
import type { BrowserPickResult } from '@buddy-shared/browser/browserSelection'
import type { DesktopBrowserGuestSurfaceHost } from '@/platform/browser/browserGuestSurface'
import { browserQuote } from '@buddy-shared/browser/__tests__/browserSelectionFixture'
import { createBuddyUserContent } from '@buddy-shared/conversation/buddyUserContent'
import { deferred } from '@buddy-tests/deferred'
import { NMessageProvider } from 'naive-ui'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createApp, h, nextTick, provide, shallowRef } from 'vue'
import { useBrowserPresentationLocations } from '@/platform/browser/useBrowserPresentationLocations'
import { WorkbenchSelectionReferences, workbenchSelectionReferencesKey } from '@/shared/ui/selection/workbenchSelectionReferences'
import DesktopBrowserContextSurface from '../DesktopBrowserContextSurface.vue'

function browserState(): DesktopBrowserState {
  return {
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
}

it('replaces the working page with a window anchor, cancels the old pick, and restores controls without reloading', async () => {
  const state = browserState()
  let detached: string[] = []
  let changed!: () => void
  const pick = deferred<BrowserPickResult>()
  const api = {
    ensureSession: vi.fn(async () => state),
    listDownloads: async () => [],
    onDownloadsChanged: () => () => {},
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

function mountSurface(listDownloads: DesktopBrowserApi['listDownloads'] = async () => []) {
  const state = shallowRef(browserState())
  const visible = shallowRef(true)
  const surfaceKey = shallowRef(0)
  const listeners = new Set<() => void>()
  const api = {
    ensureSession: async () => state.value,
    listDetachedSessions: async () => [],
    onPresentationLocationsChanged: () => () => {},
    movePresentation: async () => {},
    listDownloads,
    onDownloadsChanged(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    downloadAction: vi.fn<DesktopBrowserApi['downloadAction']>().mockResolvedValue(true),
  }
  const root = document.body.appendChild(document.createElement('main'))
  const app = createApp({ setup() {
    const guestHost: DesktopBrowserGuestSurfaceHost = {
      presentations: useBrowserPresentationLocations(api, () => {}),
      show(_, surface) { surface.onPresented() },
      hide() {},
    }
    return () => h(NMessageProvider, null, { default: () => h(DesktopBrowserContextSurface, {
      key: surfaceKey.value,
      api: api as unknown as DesktopBrowserApi,
      tab: { kind: 'browser', scope: 'independent', id: state.value.sessionId, conversationId: null, browserKey: state.value.sessionId },
      guestHost,
      state: state.value,
      language: 'en-US',
      visible: visible.value,
      updateState() {},
      sessionReady() {},
    }) })
  } })
  app.mount(root)
  onTestFinished(() => {
    app.unmount()
    root.remove()
  })
  const button = (id: string) => document.querySelector<HTMLButtonElement>(`[data-testid="browser-${id}"]`)
  return { state, visible, surfaceKey, listeners, button, downloadAction: api.downloadAction }
}

it('keeps download order, unknown sizes and actions in sync without replacing the page', async () => {
  const download: BrowserDownload = { id: 'new', filename: 'new.zip', receivedBytes: 1024, totalBytes: 4096, status: 'progressing' }
  const entries: BrowserDownload[] = [
    download,
    { ...download, id: 'stream', filename: 'stream.bin', totalBytes: 0 },
    { ...download, id: 'saved', filename: 'saved.txt', status: 'completed' },
    { ...download, id: 'failed', filename: 'failed.txt', status: 'interrupted' },
    { ...download, id: 'cancelled', filename: 'cancelled.txt', status: 'cancelled' },
  ]
  const { button, downloadAction, listeners } = mountSurface(async () => entries.slice())
  await vi.waitFor(() => expect(button('downloads')?.textContent).toContain('2'))
  const guest = button('guest-surface')
  button('downloads')!.click()
  await nextTick()
  const panel = button('downloads-panel')!
  expect([...panel.querySelectorAll('bdi')].map(node => node.textContent)).toEqual(entries.map(item => item.filename))
  expect(panel.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('25')
  expect(panel.querySelectorAll('[role="progressbar"]')).toHaveLength(1)
  expect(panel.textContent).toContain('1 KB / 4 KB')
  expect(panel.textContent).toContain('Download failed')
  expect(panel.textContent).toContain('Canceled')
  expect(panel.querySelectorAll('button')).toHaveLength(3)
  button('download-reveal')!.click()
  expect(downloadAction).toHaveBeenCalledWith('session', 'saved', 'reveal')
  entries[0] = { ...download, status: 'cancelled' }
  button('download-cancel')!.click()
  expect(downloadAction).toHaveBeenCalledWith('session', 'new', 'cancel')
  await vi.waitFor(() => expect(panel.querySelector('li')?.textContent).toContain('Canceled'))
  entries[1] = { ...entries[1]!, status: 'completed' }
  listeners.forEach(listener => listener())
  await vi.waitFor(() => expect(button('download-cancel')).toBeNull())
  expect(button('guest-surface')).toBe(guest)
})

it('distinguishes a failed list from an empty one and keeps action errors with the originating session', async () => {
  const request = deferred<boolean>()
  const list = vi.fn<DesktopBrowserApi['listDownloads']>()
    .mockRejectedValueOnce(new Error('unavailable'))
    .mockResolvedValue([{ id: 'saved', filename: 'saved.txt', receivedBytes: 1, totalBytes: 1, status: 'completed' }])
  const { button, downloadAction, state } = mountSurface(list)
  await vi.waitFor(() => expect(button('downloads')).not.toBeNull())
  button('downloads')!.click()
  await vi.waitFor(() => expect(button('downloads-panel')?.textContent).toContain('Could not load downloads'))
  button('downloads-panel')!.querySelector('button')!.click()
  await vi.waitFor(() => expect(button('download-reveal')).not.toBeNull())
  downloadAction.mockResolvedValueOnce(false).mockReturnValueOnce(request.promise)
  button('download-reveal')!.click()
  await vi.waitFor(() => expect(document.querySelector('.n-message')?.textContent).toContain('Could not show the file'))
  button('download-reveal')!.click()
  state.value = { ...state.value, sessionId: 'next', pageId: 'next-page' }
  await nextTick()
  request.resolve(false)
  await request.promise
  await nextTick()
  expect(document.querySelectorAll('.n-message')).toHaveLength(1)
})

it('drops the old session’s pending downloads and failures without focusing or opening another tab', async () => {
  const old = deferred<BrowserDownload[]>()
  const { button, state, visible, listeners } = mountSurface(async session => session === 'session' ? old.promise : [])
  await vi.waitFor(() => expect(button('downloads')).not.toBeNull())
  button('downloads')!.click()
  await nextTick()
  expect(button('downloads-panel')?.textContent).toContain('Loading downloads')
  const focus = document.body.appendChild(document.createElement('input'))
  onTestFinished(() => focus.remove())
  focus.focus()
  state.value = { ...state.value, sessionId: 'next', pageId: 'next-page' }
  await nextTick()
  old.reject(new Error('old session closed'))
  await vi.waitFor(() => expect(button('downloads')?.getAttribute('aria-expanded')).toBe('false'))
  expect(listeners.size).toBe(1)
  expect(document.activeElement).toBe(focus)
  button('downloads')!.click()
  await vi.waitFor(() => expect(button('downloads-panel')?.textContent).toContain('No downloads yet'))
  visible.value = false
  await nextTick()
  expect(listeners.size).toBe(0)
})

it('announces each visible blocking notice once across state refreshes and tab changes', async () => {
  const { state, visible, surfaceKey, button } = mountSurface()
  await vi.waitFor(() => expect(button('downloads')).not.toBeNull())
  const initial = state.value
  visible.value = false
  state.value = { ...initial, notice: { id: 'notice-1', kind: 'popup-blocked' } }
  await nextTick()
  expect(document.querySelector('.n-message')).toBeNull()
  visible.value = true
  await vi.waitFor(() => expect(document.querySelector('.n-message')?.textContent).toContain('Blocked a pop-up'))
  const first = state.value
  state.value = { ...first, title: 'Updated' }
  await nextTick()
  expect(document.querySelectorAll('.n-message')).toHaveLength(1)
  state.value = { ...initial, sessionId: 'next', pageId: 'next-page' }
  await vi.waitFor(() => expect(document.querySelector('.n-message')).toBeNull())
  surfaceKey.value++
  state.value = first
  await nextTick()
  await vi.waitFor(() => expect(button('downloads')).not.toBeNull())
  await nextTick()
  expect(document.querySelector('.n-message')).toBeNull()
  state.value = { ...first, notice: { id: 'notice-2', kind: 'download-blocked' } }
  await vi.waitFor(() => expect(document.body.textContent).toContain('Blocked a download'))
  state.value = first
  await vi.waitFor(() => expect(document.querySelector('.n-message')).toBeNull())
  expect(button('guest-surface')).not.toBeNull()
})
