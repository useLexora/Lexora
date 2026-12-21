// @vitest-environment jsdom
import type { DesktopBrowserApi, DesktopBrowserState } from '@buddy-electron/shared/desktopApi'
import type { BrowserFindInput, BrowserFindResult, BrowserPageShortcut } from '@buddy-shared/browser/browserPageTools'
import type { DesktopBrowserGuestSurfaceHost } from '@/platform/browser/browserGuestSurface'
import { deferred } from '@buddy-tests/deferred'
import { NMessageProvider } from 'naive-ui'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createApp, h, nextTick, shallowRef } from 'vue'
import { createMemoryHistory, createRouter, routerKey } from 'vue-router'
import { useBrowserPresentationLocations } from '@/platform/browser/useBrowserPresentationLocations'
import { getBrowserToolbarMenuActions } from '../browserToolbarMenu'
import DesktopBrowserContextSurface from '../DesktopBrowserContextSurface.vue'

function surface() {
  const state = shallowRef<DesktopBrowserState>({
    sessionId: 'session',
    pageId: 'page',
    conversationId: null,
    documentVersion: 2,
    url: 'https://source.test/doc',
    title: 'Document',
    visible: true,
    status: 'ready',
    security: { kind: 'secure', origin: 'https://source.test' },
    error: null,
    canGoBack: false,
    canGoForward: false,
    profileMode: 'default',
    zoomFactor: 1,
    controlEpoch: 0,
    controller: 'human',
  })
  const delayed = deferred<BrowserFindResult>()
  const requests: BrowserFindInput[] = []
  const listeners = new Set<(event: BrowserPageShortcut) => void>()
  const api = {
    ensureSession: async () => state.value,
    listDownloads: async () => [],
    onDownloadsChanged: () => () => {},
    listDetachedSessions: async () => [],
    onPresentationLocationsChanged: () => () => {},
    movePresentation: async () => {},
    onPageShortcut(listener: (event: BrowserPageShortcut) => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async findInPage(input: BrowserFindInput) {
      requests.push(input)
      if (!('text' in input))
        return null
      if (input.text === 'a')
        return delayed.promise
      return { active: input.action === 'next' ? 2 : 1, matches: 3 }
    },
    reload: vi.fn(async () => {}),
  }
  const root = document.body.appendChild(document.createElement('main'))
  const app = createApp({ setup() {
    const guestHost: DesktopBrowserGuestSurfaceHost = {
      presentations: useBrowserPresentationLocations(api, () => {}),
      show(_, surface) { surface.onPresented() },
      hide() {},
    }
    return () => h(NMessageProvider, null, { default: () => h(DesktopBrowserContextSurface, {
      api: api as unknown as DesktopBrowserApi,
      tab: { kind: 'browser', scope: 'independent', id: 'tab', conversationId: null, browserKey: 'tab' },
      guestHost,
      state: state.value,
      openLocalFile: async () => false,
      language: 'en-US',
      visible: true,
      updateState(next) { state.value = next },
      sessionReady() {},
    }) })
  } })
  app.provide(routerKey, createRouter({ history: createMemoryHistory(), routes: [] }))
  app.mount(root)
  onTestFinished(() => {
    app.unmount()
    root.remove()
  })
  return {
    root,
    state,
    delayed,
    requests,
    api,
    address: () => root.querySelector<HTMLInputElement>('[data-testid="browser-address"]'),
    field: () => root.querySelector<HTMLInputElement>('[role="search"] input'),
    count: () => root.querySelector('[role="search"] [role="status"]')?.textContent?.trim(),
    send(command: BrowserPageShortcut['command'], pageId = 'page') {
      for (const listener of listeners)
        listener({ command, pageId, sessionId: 'session' })
    },
  }
}

function key(target: HTMLElement, key: string, modifiers: KeyboardEventInit = {}) {
  return target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...modifiers }))
}

it('routes shortcuts only for the matching page, selects its address, and cleans up search on a document switch', async () => {
  const { send, field, address, api, state, requests } = surface()
  await vi.waitFor(() => expect(address()).not.toBeNull())
  send('find', 'old-page')
  await nextTick()
  expect(field()).toBeNull()
  send('address')
  expect(document.activeElement).toBe(address())
  expect(address()!.selectionEnd).toBe(state.value.url.length)
  expect(key(address()!, 'F5')).toBe(false)
  await vi.waitFor(() => expect(api.reload).toHaveBeenCalledWith('session'))
  expect(key(address()!, 'f', { metaKey: true })).toBe(false)
  await vi.waitFor(() => expect(document.activeElement).toBe(field()))
  expect(requests.at(-1)).toEqual({ sessionId: 'session', pageId: 'page', documentVersion: 2, action: 'open' })
  state.value = { ...state.value, documentVersion: 3 }
  await vi.waitFor(() => expect(field()).toBeNull())
  expect(requests.at(-1)).toMatchObject({ documentVersion: 2, action: 'dismiss' })
})

it('keeps the latest count, handles Enter and Shift+Enter and excludes IME Escape', async () => {
  const { send, field, address, count, delayed, requests } = surface()
  await vi.waitFor(() => expect(address()).not.toBeNull())
  send('find')
  await vi.waitFor(() => expect(field()).not.toBeNull())
  const input = field()!
  for (const value of ['a', 'ab']) {
    input.value = value
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
  }
  await vi.waitFor(() => expect(count()).toBe('1/3'))
  delayed.resolve({ active: 5, matches: 100 })
  await delayed.promise
  await nextTick()
  expect(count()).toBe('1/3')
  key(input, 'Enter')
  await vi.waitFor(() => expect(count()).toBe('2/3'))
  key(input, 'Enter', { shiftKey: true })
  await vi.waitFor(() => expect(count()).toBe('1/3'))
  expect(requests.at(-1)).toMatchObject({ action: 'previous', text: 'ab' })
  key(input, 'Escape', { isComposing: true })
  await nextTick()
  expect(field()).toBe(input)
  key(input, 'Escape')
  await vi.waitFor(() => expect(field()).toBeNull())
  expect(requests.at(-1)).toMatchObject({ action: 'close' })
})

it('permits search without offering external handoff in the private toolbar', () => {
  const actions = getBrowserToolbarMenuActions({ canDetach: false, busyAction: null, devToolsOpen: false, incognito: true, url: 'https://source.test/doc' })
  expect(actions.find(item => item.key === 'find-in-page')?.disabled).toBe(false)
  expect(actions.find(item => item.key === 'open-external')?.disabled).toBe(true)
})
