// @vitest-environment jsdom
import type { DesktopBrowserApi, DesktopBrowserState } from '@buddy-electron/shared/desktopApi'
import type { DesktopBrowserGuestSurfaceHost } from '@/platform/browser/browserGuestSurface'
import { INCOGNITO_TAB_PREFIX } from '@buddy-shared/browser/browserDesktopApi'
import { NMessageProvider } from 'naive-ui'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createApp, h, nextTick, shallowRef } from 'vue'
import { createMemoryHistory, createRouter, routerKey } from 'vue-router'
import { contextPanelFixture } from '@/modules/tasks/state/context-panel/__tests__/contextPanelFixture'
import { useTaskResourcePanel } from '@/modules/tasks/state/context-panel/useTaskResourcePanel'
import { BrowserGuestCatalog } from '@/platform/browser/BrowserGuestCatalog'
import DesktopBrowserContextSurface from '../DesktopBrowserContextSurface.vue'
import DesktopBrowserTabOverview from '../DesktopBrowserTabOverview.vue'

function state(sessionId: string, overrides: Partial<DesktopBrowserState> = {}): DesktopBrowserState {
  return {
    sessionId,
    pageId: `page-${sessionId}`,
    documentVersion: 1,
    conversationId: null,
    controlEpoch: 0,
    controller: 'human',
    profileMode: 'default',
    zoomFactor: 1,
    canGoBack: false,
    canGoForward: false,
    error: null,
    security: { kind: 'secure', origin: 'https://example.com' },
    status: 'ready',
    title: sessionId,
    url: 'https://example.com/path?token=confidential#secret',
    visible: false,
    ...overrides,
  }
}

function fixture() {
  const active = shallowRef<string | null>('task-1')
  const mode = shallowRef<'independent' | 'task'>('task')
  const { options, scope } = contextPanelFixture({ activeConversationId: active, mode })
  const sessions = new Set<string>()
  const windows = new Set<string>()
  const focus = shallowRef('main')
  const browser = {
    ensureSession: async () => { throw new Error('Unexpected new session') },
    onStateChanged: () => () => {},
    onChildTabOpened: () => () => {},
    onDetachedPageClosed: () => () => {},
    onGuestsChanged: () => () => {},
    listGuests: async () => [...sessions].map(sessionId => ({ sessionId, partition: 'default' })),
    listDetachedSessions: async () => [],
    revealAgentPage: async () => { throw new Error('Unexpected browser handoff') },
    setManualTabTask: async () => {},
    close: async (sessionId: string) => { sessions.delete(sessionId) },
    chooseHtml: async () => null,
    navigate: async () => { throw new Error('Unexpected navigation') },
    openFile: async () => { throw new Error('Unexpected file') },
    openArtifact: async () => { throw new Error('Unexpected artifact') },
  }
  const guestCatalog = new BrowserGuestCatalog(browser)
  onTestFinished(() => guestCatalog.dispose())
  const panel = scope.run(() => useTaskResourcePanel({
    ...options,
    browser,
    guestCatalog,
    browserTabTasks: {
      title: id => id === 'task-2' ? 'Research' : undefined,
      loadTitles: async ids => new Map(ids.map(id => [id, `History ${id}`])),
      revealTask: async (id) => { active.value = id },
      revealDraft: async () => false,
    },
    autoCollapse: shallowRef(true),
    linkOpening: shallowRef('in-app'),
    files: { resolve: async () => { throw new Error('Unexpected file') } },
    openFile: async () => {},
  }))!
  panel.connectGroupWindows({
    open: async (id) => { windows.add(id) },
    has: id => windows.has(id),
    close: (id) => { windows.delete(id) },
    focus: (id) => { focus.value = id },
    onCloseRequest: () => () => {},
    onClosing: () => () => {},
    canPresent: () => true,
    canMove: () => true,
  })
  function add(session: DesktopBrowserState) {
    panel.addBrowser()
    const tab = panel.activeTab.value!
    if (tab.kind !== 'browser')
      throw new Error('Expected a browser tab')
    sessions.add(session.sessionId)
    panel.retainBrowserSession(session, tab.browserKey)
    return tab
  }
  async function open() {
    await panel.openPanel()
    await guestCatalog.refresh()
    const root = document.body.appendChild(document.createElement('main'))
    const guests: DesktopBrowserGuestSurfaceHost = { presentations: null, show() {}, hide() {} }
    const show = shallowRef(true)
    const app = createApp({ render: () => show.value
      ? h(DesktopBrowserTabOverview, {
          panel,
          guests,
          language: 'en-US',
          onDismiss: () => show.value = false,
        })
      : null })
    app.mount(root)
    onTestFinished(() => {
      app.unmount()
      root.remove()
    })
    await vi.waitFor(() => expect(document.querySelector('[data-testid="browser-tab-overview"]')).not.toBeNull())
    return show
  }
  return { add, panel, sessions, active, mode, open, focus }
}

function row(name: string) {
  const item = Array.from(document.querySelectorAll('[data-testid="browser-tab-overview"] li')).find(item => item.textContent?.includes(name))
  if (!item)
    throw new Error(`Missing row: ${name}`)
  const [locate, close] = item.querySelectorAll('button')
  return { item, locate: locate!, close: close! }
}

it('lists only live regular tabs, searches by task, and locates an existing background tab without replacing it', async () => {
  const f = fixture()
  const original = f.add(state('Report'))
  f.add(state('Private title', { profileMode: 'incognito' }))
  const key = `${INCOGNITO_TAB_PREFIX}hidden`
  f.panel.registerChildBrowser(original.id, key, true)
  f.sessions.add('Private key')
  f.panel.retainBrowserSession(state('Private key'), key)
  f.add(state('Evicted'))
  f.sessions.delete('Evicted')
  f.panel.addBrowser()
  f.active.value = 'task-2'
  f.add(state('Search results'))
  const show = await f.open()
  expect(document.body.textContent).toContain('Regular tabs across tasks (2)')
  expect(document.body.textContent).not.toMatch(/Private|confidential|secret|Evicted/)
  expect(row('Report').item.textContent).toContain('Background')
  expect(row('Report').item.textContent).toContain('example.com')
  expect(row('Search results').item.textContent).toContain('Research')
  const input = document.querySelector<HTMLInputElement>('[data-testid="browser-tab-overview"] input')!
  input.value = 'History task-1'
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await nextTick()
  expect(document.querySelectorAll('[data-testid="browser-tab-overview"] li')).toHaveLength(1)
  row('Report').locate.click()
  await vi.waitFor(() => expect(show.value).toBe(false))
  expect(f.active.value).toBe('task-1')
  expect(f.panel.activeTab.value?.id).toBe(original.id)
  expect(f.panel.browserStates.value[original.id]?.sessionId).toBe('Report')
})

it('blocks pinned and controlled pages, invalidates stale confirmation and closes only the selected background session', async () => {
  const f = fixture()
  f.add(state('Working', { controller: 'agent' }))
  f.add(state('Claimed', { workState: 'working' }))
  const pinned = f.add(state('Pinned page'))
  f.panel.setTabPinned(pinned.id, true)
  const report = f.add(state('Report'))
  f.active.value = 'task-2'
  const active = f.add(state('Editor'))
  await f.open()
  for (const name of ['Working', 'Claimed', 'Pinned page'])
    expect(row(name).close.disabled).toBe(true)
  row('Report').close.click()
  await nextTick()
  expect(f.sessions.has('Report')).toBe(true)
  const confirmation = () => document.querySelector<HTMLElement>('[data-testid="browser-tab-confirm"]')!
  expect(confirmation().textContent).toContain('Report')
  f.panel.updateBrowserState(state('Report', { workState: 'working', controlEpoch: 1 }))
  await nextTick()
  expect(confirmation().querySelector('button:last-child')?.hasAttribute('disabled')).toBe(true)
  f.panel.updateBrowserState(state('Report', { controlEpoch: 2 }))
  await nextTick()
  expect(confirmation().querySelector('[role="alert"]')).not.toBeNull()
  confirmation().querySelector('button')!.click()
  await nextTick()
  row('Report').close.click()
  await nextTick()
  confirmation().querySelector<HTMLButtonElement>('button:last-child')!.click()
  await vi.waitFor(() => expect(f.panel.hasTab(report.id)).toBe(false))
  expect(f.panel.browserStates.value[report.id]).toBeUndefined()
  expect(f.sessions).toEqual(new Set(['Working', 'Claimed', 'Pinned page', 'Editor']))
  expect(f.panel.activeTab.value?.id).toBe(active.id)
  expect(f.panel.isOpen.value).toBe(true)
})

it('locates tabs in their existing resource window without navigating the main task', async () => {
  const f = fixture()
  const report = f.add(state('Report'))
  await f.panel.transferTab(report.id, 'new')
  const group = f.panel.groupOf(report.id)
  f.focus.value = 'main'
  f.active.value = 'task-2'
  const active = f.add(state('Editor'))
  const show = await f.open()
  row('Report').locate.click()
  await vi.waitFor(() => expect(show.value).toBe(false))
  expect(group).not.toBe('main')
  expect(f.focus.value).toBe(group)
  expect(f.panel.focusedTab.value?.id).toBe(report.id)
  expect(f.panel.activeTab.value?.id).toBe(active.id)
  expect(f.active.value).toBe('task-2')
})

it('can show an independent tab hidden by task mode without changing its ownership or the current scope', async () => {
  const f = fixture()
  f.mode.value = 'independent'
  const independent = f.add(state('Newspaper'))
  f.mode.value = 'task'
  const active = f.add(state('Work'))
  const show = await f.open()
  expect(f.panel.tabs.value.map(tab => tab.id)).toEqual([active.id])
  expect(row('Newspaper').locate.textContent).toContain('Open in a new window')
  row('Newspaper').locate.click()
  await vi.waitFor(() => expect(show.value).toBe(false))
  expect(f.focus.value).not.toBe('main')
  expect(f.panel.groupActiveTab(f.focus.value)).toMatchObject({ id: independent.id, scope: 'independent' })
  expect(f.panel.activeTab.value?.id).toBe(active.id)
  expect(f.mode.value).toBe('task')
  expect(f.panel.browserStates.value[independent.id]?.sessionId).toBe('Newspaper')
})

it.each(['limit', 'failed'] as const)('offers tab management on popup or session capacity errors: %s', async (source) => {
  const page = source === 'failed' ? null : state('Page', { notice: { id: 'limited', kind: 'tab-limit' } })
  const api = {
    ensureSession: async () => {
      if (!page)
        throw new Error('BrowserHostError: BROWSER_SESSION_LIMIT_REACHED')
      return page
    },
    listDownloads: async () => [],
    onDownloadsChanged: () => () => {},
  }
  const root = document.body.appendChild(document.createElement('main'))
  let opened = false
  const app = createApp({ render: () => h(NMessageProvider, null, { default: () => h(DesktopBrowserContextSurface, {
    api: api as unknown as DesktopBrowserApi,
    tab: { kind: 'browser', scope: 'task:task-1', id: 'tab', conversationId: 'task-1' },
    guestHost: {
      presentations: { location: () => 'main' as const, refresh: async () => {}, isMoving: () => false, move: async () => {} },
      show: (_, surface) => surface.onPresented(),
      hide() {},
    },
    state: page,
    openLocalFile: async () => false,
    language: 'en-US',
    visible: true,
    updateState() {},
    sessionReady() {},
    onManageTabs: () => { opened = true },
  }) }) })
  app.provide(routerKey, createRouter({ history: createMemoryHistory(), routes: [] }))
  app.mount(root)
  onTestFinished(() => {
    app.unmount()
    root.remove()
  })
  const button = () => root.querySelector<HTMLButtonElement>(`[data-testid="browser-${source === 'limit' ? 'limit' : 'error'}-manage-tabs"]`)
  await vi.waitFor(() => expect(button()).not.toBeNull())
  expect(root.textContent).toContain('Tab limit reached')
  button()!.click()
  expect(opened).toBe(true)
})
