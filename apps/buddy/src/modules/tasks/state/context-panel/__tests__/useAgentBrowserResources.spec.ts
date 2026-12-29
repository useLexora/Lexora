import type { DesktopBrowserState } from '@buddy-electron/shared/desktopApi'
import { browserAgentTabId } from '@buddy-shared/browser/session'
import { deferred } from '@buddy-tests/deferred'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { effectScope, nextTick, shallowRef } from 'vue'
import { BrowserGuestCatalog } from '@/platform/browser/BrowserGuestCatalog'
import { browserTabId } from '../../../model/context-panel/taskContextPanel'
import { useBrowserTabOverview } from '../useBrowserTabOverview'
import { useTaskResourcePanel } from '../useTaskResourcePanel'
import { contextPanelFixture } from './contextPanelFixture'

type PanelOptions = Parameters<typeof useTaskResourcePanel>[0]

function agentState(runId: string, sessionId = runId, conversationId = 'task'): DesktopBrowserState {
  return {
    sessionId,
    conversationId,
    owner: { runId, buddyId: `buddy-${runId}` },
    pageId: `page-${sessionId}`,
    url: `https://example.com/${runId}`,
    title: runId,
    controller: 'agent',
    controlEpoch: 1,
    profileMode: 'default',
    status: 'ready',
    canGoBack: false,
    canGoForward: false,
    security: { kind: 'secure', origin: 'https://example.com' },
    error: null,
    zoomFactor: 1,
    visible: false,
  }
}

function tabId(runId: string, conversationId = 'task') {
  return browserTabId(conversationId, browserAgentTabId(runId))
}

function backgroundState(sessionId = 'worker', conversationId = 'task'): DesktopBrowserState {
  return {
    ...agentState('run', sessionId, conversationId),
    owner: { runId: 'run', buddyId: 'agent', tabId: 't0123456789ab', turn: { generation: 1, branchId: 'branch' } },
    background: true,
  }
}

function fixture(mode: 'task' | 'space' | 'independent' = 'task') {
  const activeConversationId = shallowRef<string | null>('task')
  const f = contextPanelFixture({
    activeConversationId,
    mode: shallowRef(mode),
    scopeSpaceIds: shallowRef(new Map([['task:task', 'space'], ['task:other', 'space']])),
  })
  const sessions = new Map<string, DesktopBrowserState>()
  let stateListener: (state: DesktopBrowserState) => void = () => {}
  let guestListener = () => {}
  let detachedClose!: Parameters<PanelOptions['browser']['onDetachedPageClosed']>[0]
  const browser: PanelOptions['browser'] = {
    onStateChanged: (listener) => {
      stateListener = listener
      return () => stateListener = () => {}
    },
    onGuestsChanged: (listener) => {
      guestListener = listener
      return () => guestListener = () => {}
    },
    listGuests: async () => [...sessions.values()].map(state => ({ sessionId: state.sessionId, pageId: state.pageId, partition: 'test', owner: state.owner, conversationId: state.conversationId ?? undefined })),
    listDetachedSessions: async () => [],
    onChildTabOpened: () => () => {},
    onDetachedPageClosed: (listener) => {
      detachedClose = listener
      return () => detachedClose = () => {}
    },
    chooseHtml: async () => null,
    setManualTabTask: async () => {},
    ensureSession: async (conversationId, key) => {
      const state = [...sessions.values()].find(state => state.conversationId === conversationId && state.owner && browserAgentTabId(state.owner.runId, state.owner.tabId) === key)
      if (!state)
        throw new Error('BROWSER_SESSION_NOT_FOUND')
      return state
    },
    revealAgentPage: async ({ sessionId, pageId }) => {
      const state = sessions.get(sessionId)
      if (!state?.owner || state.pageId !== pageId)
        throw new Error('BROWSER_TAB_GONE')
      const { background: _, ...next } = state
      sessions.set(sessionId, next)
      stateListener(next)
      return next
    },
    close: async (sessionId) => {
      sessions.delete(sessionId)
      guestListener()
    },
    navigate: async () => { throw new Error('Unexpected navigation') },
    openArtifact: async () => { throw new Error('Unexpected artifact') },
    openFile: async () => { throw new Error('Unexpected file') },
  }
  const guestCatalog = new BrowserGuestCatalog(browser)
  onTestFinished(() => guestCatalog.dispose())
  const panelOptions: PanelOptions = {
    guestCatalog,
    ...f.options,
    browser,
    browserTabTasks: {
      title: id => `Task ${id}`,
      loadTitles: async () => new Map(),
      revealTask: async (id) => { activeConversationId.value = id },
      revealDraft: async () => false,
    },
    autoCollapse: shallowRef(false),
    linkOpening: shallowRef('in-app'),
    files: { resolve: async () => { throw new Error('Unexpected file') } },
    openFile: async () => { throw new Error('Unexpected file') },
  }
  function mount(scope = effectScope()) {
    onTestFinished(() => scope.stop())
    const panel = scope.run(() => useTaskResourcePanel(panelOptions))!
    const overview = scope.run(() => useBrowserTabOverview(panel, { presentations: null }, key => key))!
    return { panel, overview }
  }
  return {
    ...f,
    ...mount(f.scope),
    mount,
    panelOptions,
    browser,
    sessions,
    activeConversationId,
    publish: (state: DesktopBrowserState) => {
      sessions.set(state.sessionId, state)
      stateListener(state)
    },
    lateState: (state: DesktopBrowserState) => stateListener(state),
    lateClose: (state: DesktopBrowserState) => detachedClose(state),
    guestsChanged: () => guestListener(),
  }
}

describe('agent browser resources', () => {
  it.each(['task', 'space', 'independent'] as const)('keeps background pages out of the %s tab strip until the user locates the original page', async (mode) => {
    const f = fixture(mode)
    const state = backgroundState('worker', 'other')
    f.publish(state)
    await vi.waitFor(() => expect(f.overview.tabs.value).toHaveLength(1))
    expect(f.panel.allTabs.value).toEqual([])
    expect(f.panel.tabs.value).toEqual([])
    expect(f.panel.activeTab.value).toBeNull()
    expect(f.panel.isOpen.value).toBe(false)
    expect(f.operations).toEqual([])
    expect(f.panel.snapshot()).toEqual({ tabs: [], selections: [] })
    const [entry] = f.overview.tabs.value
    expect(entry).toMatchObject({ sessionId: 'worker', owner: 'Task other', active: false, canClose: false, working: true })
    f.panel.openView('document', 'Report')
    f.publish({ ...state, title: 'Updated in background' })
    expect(f.panel.allTabs.value.map(tab => tab.id)).toEqual(['document'])
    expect(f.panel.activeTab.value?.id).toBe('document')
    expect(f.overview.tabs.value[0]?.title).toBe('Updated in background')
    expect(await f.overview.locate(entry!)).toBe(true)
    expect(f.activeConversationId.value).toBe(mode === 'task' ? 'other' : 'task')
    expect(f.panel.isOpen.value).toBe(true)
    expect(f.panel.activeTab.value?.id).toBe(entry!.id)
    expect(f.panel.activeBrowserState.value).toMatchObject({ sessionId: state.sessionId, pageId: state.pageId, title: 'Updated in background', controller: 'agent', controlEpoch: 1 })
    expect(f.panel.activeBrowserState.value?.background).toBeUndefined()
    expect(f.overview.tabs.value).toHaveLength(1)
    expect(f.overview.tabs.value[0]?.active).toBe(true)
    f.lateState(state)
    expect(f.panel.activeBrowserState.value?.title).toBe('Updated in background')
    expect(f.sessions.size).toBe(1)
  })

  it('rediscovers both background and handed-off pages on remount and promotes only the requested page', async () => {
    const f = fixture()
    const hidden = backgroundState()
    const visible = { ...agentState('shown'), controller: 'human' as const, workState: 'user_controlled' as const }
    f.publish(hidden)
    f.publish(visible)
    await vi.waitFor(() => expect(f.overview.tabs.value).toHaveLength(2))
    f.scope.stop()
    const { panel, overview } = f.mount()
    await vi.waitFor(() => expect(overview.tabs.value).toHaveLength(2))
    expect(panel.allTabs.value.map(tab => tab.id)).toEqual([tabId('shown')])
    expect(panel.activeTab.value).toBeNull()
    expect(panel.isOpen.value).toBe(false)
    const entry = overview.tabs.value.find(item => item.sessionId === hidden.sessionId)!
    f.browser.revealAgentPage = async () => {
      const { background: _, ...next } = hidden
      f.sessions.set(next.sessionId, next)
      return next
    }
    expect(await overview.locate(entry)).toBe(true)
    expect(panel.activeBrowserState.value?.pageId).toBe(hidden.pageId)
    panel.selectTab(tabId('shown'))
    expect(panel.activeBrowserState.value).toEqual(visible)
    panel.selectTab(entry.id)
    expect(panel.activeBrowserState.value?.sessionId).toBe(hidden.sessionId)
    expect(panel.tabs.value).toHaveLength(2)
  })

  it('handles explicit presentation, guest replacement with an error, and retry on the same session', async () => {
    const f = fixture()
    const state = backgroundState()
    f.publish(state)
    await vi.waitFor(() => expect(f.overview.tabs.value).toHaveLength(1))
    const original = f.overview.tabs.value[0]!
    const { background: _, ...shown } = state
    f.publish(shown)
    const source = { conversationId: 'task', runId: 'run', tabId: shown.owner!.tabId }
    await f.host.execute({ action: 'open', target: { kind: 'browser', source } }, 'harness')
    await vi.waitFor(() => expect(f.panel.activeBrowserState.value).toEqual(shown))
    expect(f.panel.isOpen.value).toBe(true)
    const failure: DesktopBrowserState = { ...shown, pageId: 'replacement', status: 'error', error: { code: 'BROWSER_PAGE_CRASHED', message: 'Page crashed' } }
    f.publish(failure)
    f.lateClose(shown)
    f.guestsChanged()
    await vi.waitFor(() => expect(f.panel.activeBrowserState.value).toEqual(failure))
    expect(await f.overview.locate(original)).toBe(false)
    const retry: DesktopBrowserState = { ...failure, status: 'loading', error: null }
    f.publish(retry)
    f.lateClose(shown)
    f.lateState(shown)
    await f.panelOptions.guestCatalog.refresh()
    await nextTick()
    expect(f.panel.activeBrowserState.value).toEqual(retry)
    expect(f.panel.tabs.value.map(tab => tab.id)).toEqual([original.id])
  })

  it('does not resurrect a destroyed background page through a late reveal, state or descriptor lookup', async () => {
    const f = fixture()
    const state = backgroundState()
    const { background: _, ...shown } = state
    f.publish(state)
    await vi.waitFor(() => expect(f.overview.tabs.value).toHaveLength(1))
    const pending = deferred<DesktopBrowserState>()
    f.browser.revealAgentPage = () => pending.promise
    const locating = f.overview.locate(f.overview.tabs.value[0]!)
    f.sessions.delete(state.sessionId)
    f.guestsChanged()
    await vi.waitFor(() => expect(f.panel.browserStates.value).toEqual({}))
    pending.resolve(shown)
    expect(await locating).toBe(false)
    f.lateState(shown)
    f.lateState(state)
    f.publish(agentState('still-live'))
    await vi.waitFor(() => expect(f.overview.tabs.value.map(tab => tab.sessionId)).toEqual(['still-live']))
    expect(f.panel.allTabs.value.map(tab => tab.id)).toEqual([tabId('still-live')])
    expect(f.panel.activeTab.value).toBeNull()
    expect(f.panel.isOpen.value).toBe(false)
  })

  it('does not navigate back or take focus if the task changes while revealing a live page', async () => {
    const f = fixture('space')
    const state = backgroundState()
    f.publish(state)
    await vi.waitFor(() => expect(f.overview.tabs.value).toHaveLength(1))
    const pending = deferred<void>()
    const reveal = f.browser.revealAgentPage
    f.browser.revealAgentPage = async (page) => {
      await pending.promise
      return reveal(page)
    }
    const locating = f.overview.locate(f.overview.tabs.value[0]!)
    f.activeConversationId.value = 'other'
    f.panel.openView('document', 'Report')
    pending.resolve()
    expect(await locating).toBe(false)
    expect(f.activeConversationId.value).toBe('other')
    expect(f.panel.activeTab.value?.id).toBe('document')
    f.panel.discardConversation('task')
    f.lateState(state)
    f.guestsChanged()
    f.publish(agentState('next', 'next', 'other'))
    await vi.waitFor(() => expect(f.overview.tabs.value.map(tab => tab.sessionId)).toEqual(['next']))
  })

  it('rediscovers live owner pages after remount without waiting for new state events', async () => {
    const f = fixture()
    const first = agentState('first')
    const second = agentState('second')
    f.publish(first)
    f.publish(second)
    await vi.waitFor(() => expect(f.panel.tabs.value).toHaveLength(2))
    f.scope.stop()
    const latest = { ...first, title: 'Changed while detached', controller: 'human' as const }
    f.sessions.set(first.sessionId, latest)
    const scope = effectScope()
    onTestFinished(() => scope.stop())
    const panel = scope.run(() => useTaskResourcePanel(f.panelOptions))!
    await vi.waitFor(() => expect(panel.tabs.value).toHaveLength(2))
    expect(panel.isOpen.value).toBe(false)
    expect(panel.activeTab.value).toBeNull()
    expect(f.operations).toEqual([])
    await panel.toggle()
    panel.selectTab(tabId('first'))
    expect(panel.activeBrowserState.value).toEqual(latest)
    panel.selectTab(tabId('second'))
    expect(panel.activeBrowserState.value).toEqual(second)
    expect([...f.sessions.keys()]).toEqual(['first', 'second'])
  })

  it('does not register a discovered page after its pending lookup is closed', async () => {
    const f = fixture()
    const state = agentState('run')
    f.sessions.set(state.sessionId, state)
    const lookup = deferred<DesktopBrowserState>()
    const entered = deferred<void>()
    f.browser.ensureSession = () => {
      entered.resolve()
      return lookup.promise
    }
    f.guestsChanged()
    await entered.promise
    await f.host.execute({ action: 'open', target: { kind: 'browser', source: { conversationId: 'task', runId: 'run' } } }, 'harness')
    const closing = f.panel.closeTab(tabId('run'))
    lookup.resolve(state)
    expect(await closing).toBe(true)
    await nextTick()
    f.lateState(state)
    await nextTick()
    expect(f.panel.tabs.value).toEqual([])
    expect(f.panel.activeBrowserState.value).toBeNull()
    expect(f.sessions.size).toBe(0)
  })

  it.each(['task', 'space', 'independent'] as const)('discovers owner pages without opening the panel or replacing the selected resource in %s mode', async (mode) => {
    const f = fixture(mode)
    const first = agentState('first')
    const second = agentState('second')
    f.publish(first)
    f.publish(second)
    await vi.waitFor(() => expect(f.panel.tabs.value).toHaveLength(2))
    expect(f.panel.activeTab.value).toBeNull()
    expect(f.panel.isOpen.value).toBe(false)
    expect(f.operations).toEqual([])

    await f.panel.toggle()
    f.panel.selectTab(tabId('first'))
    expect(f.panel.activeBrowserState.value).toEqual(first)
    expect(await f.panel.ensureBrowserSession('task', browserAgentTabId('first'))).toEqual(first)
    f.panel.selectTab(tabId('second'))
    expect(f.panel.activeBrowserState.value).toEqual(second)
    await f.panel.toggle()
    f.publish({ ...first, title: 'Updated in background' })
    await nextTick()
    expect(f.panel.isOpen.value).toBe(false)
    expect(f.panel.activeTab.value?.id).toBe(tabId('second'))
    await f.panel.toggle()
    expect(f.panel.activeBrowserState.value).toEqual(second)

    f.panel.openView('document', 'Report')
    f.publish(agentState('third'))
    f.publish(agentState('fourth', 'other-session', 'other'))
    await vi.waitFor(() => expect(f.panel.allTabs.value).toHaveLength(5))
    expect(f.panel.activeTab.value?.id).toBe('document')
    expect(f.panel.isOpen.value).toBe(true)
    expect(f.panel.browserStates.value['browser:task']).toBeUndefined()
    if (mode === 'task') {
      f.activeConversationId.value = 'other'
      expect(f.panel.tabs.value.map(tab => tab.id)).toEqual([tabId('fourth', 'other')])
      expect(f.panel.activeTab.value).toBeNull()
      f.panel.selectTab(tabId('fourth', 'other'))
      expect(f.panel.activeBrowserState.value?.sessionId).toBe('other-session')
    }
  })

  it('presents the requested run and keeps manual task browsers separate', async () => {
    const f = fixture()
    f.publish(agentState('first'))
    f.publish(agentState('second'))
    await vi.waitFor(() => expect(f.panel.tabs.value).toHaveLength(2))
    f.panel.openBrowser()
    expect(f.panel.activeTab.value?.id).toBe('browser:task')
    for (const runId of ['second', 'first']) {
      await f.host.execute({ action: 'open', target: { kind: 'browser', source: { conversationId: 'task', runId } } }, 'harness')
      expect(f.panel.activeTab.value?.id).toBe(tabId(runId))
      expect(f.panel.activeBrowserState.value?.sessionId).toBe(runId)
    }
    f.panel.openBrowser()
    expect(f.panel.activeTab.value?.id).toBe('browser:task')
    expect(f.panel.tabs.value).toHaveLength(3)
  })

  it('rejects late states and session results after close while allowing a new session for the same run', async () => {
    const f = fixture()
    const old = agentState('run', 'old')
    f.publish(old)
    await vi.waitFor(() => expect(f.panel.tabs.value).toHaveLength(1))
    f.panel.selectTab(tabId('run'))
    const pending = deferred<DesktopBrowserState>()
    f.browser.ensureSession = () => pending.promise
    const ensuring = f.panel.ensureBrowserSession('task', browserAgentTabId('run'))
    f.sessions.delete('old')
    f.guestsChanged()
    await vi.waitFor(() => expect(f.panel.tabs.value).toEqual([]))
    pending.resolve(old)
    f.panel.retainBrowserSession(await ensuring, browserAgentTabId('run'))
    f.lateState(old)
    await nextTick()
    expect(f.panel.tabs.value).toEqual([])
    expect(f.panel.activeBrowserState.value).toBeNull()

    const replacement = agentState('run', 'new')
    f.publish(replacement)
    await vi.waitFor(() => expect(f.panel.tabs.value).toHaveLength(1))
    f.panel.selectTab(tabId('run'))
    expect(f.panel.activeBrowserState.value?.sessionId).toBe('new')
    await f.panel.closeTab(tabId('run'))
    f.lateState(replacement)
    await nextTick()
    expect(f.panel.tabs.value).toEqual([])
    expect(f.sessions.size).toBe(0)
  })

  it('restores agent pages from live guests only, never from persisted execution keys', async () => {
    const f = fixture()
    const stale = { id: tabId('stale'), kind: 'browser', scope: 'task:task', conversationId: 'task', browserKey: 'agent:stale', source: { conversationId: 'task', runId: 'stale' } }
    f.panel.restoreSnapshot({ tabs: [stale], groups: [{ id: 'old', tabs: [stale.id] }], selections: [['task:task', stale.id]] })
    expect(f.panel.allTabs.value).toEqual([])
    expect(f.panel.groupIds.value).toEqual([])
    f.publish(agentState('live'))
    await vi.waitFor(() => expect(f.panel.hasTab(tabId('live'))).toBe(true))
    f.panel.selectTab(tabId('live'))
    expect(f.panel.snapshot()).toEqual({ tabs: [], selections: [] })
  })

  it.each(['absent', 'live', 'unavailable'] as const)('closes an unbound live tab only when its owner is confirmed absent: %s', async (inspection) => {
    const f = fixture()
    f.panel.registerAgentBrowser({ conversationId: 'task', runId: 'restored' })
    f.browser.ensureSession = async () => {
      throw new Error('Lookup unavailable')
    }
    if (inspection === 'live')
      f.sessions.set('restored-session', agentState('restored', 'restored-session'))
    if (inspection === 'unavailable')
      f.browser.listGuests = async () => { throw new Error('Inspection unavailable') }
    expect(await f.panel.closeTab(tabId('restored'))).toBe(inspection === 'absent')
    expect(f.panel.hasTab(tabId('restored'))).toBe(inspection !== 'absent')
    if (inspection !== 'absent')
      expect(f.options.onError).toHaveBeenCalledOnce()
  })

  it('keeps registered pages when guest inspection fails and retries registration on the next event', async () => {
    const f = fixture()
    f.publish(agentState('first'))
    await vi.waitFor(() => expect(f.panel.tabs.value).toHaveLength(1))
    f.panel.selectTab(tabId('first'))
    const listGuests = f.browser.listGuests
    f.browser.listGuests = async () => {
      throw new Error('Host unavailable')
    }
    f.publish(agentState('second'))
    f.guestsChanged()
    await nextTick()
    expect(f.panel.tabs.value.map(tab => tab.id)).toEqual([tabId('first')])
    expect(f.panel.activeBrowserState.value?.sessionId).toBe('first')
    f.browser.listGuests = listGuests
    f.publish(agentState('second'))
    await vi.waitFor(() => expect(f.panel.tabs.value).toHaveLength(2))
    expect(f.panel.activeBrowserState.value?.sessionId).toBe('first')
  })

  it('retains the selected resource through profile replacement and does not close owner sessions on disposal', async () => {
    const f = fixture()
    const original = agentState('run', 'original')
    f.publish(original)
    await vi.waitFor(() => expect(f.panel.tabs.value).toHaveLength(1))
    f.panel.selectTab(tabId('run'))
    f.sessions.delete('original')
    f.publish({ ...agentState('run', 'private'), profileMode: 'incognito', controller: 'human' })
    f.guestsChanged()
    await vi.waitFor(() => expect(f.panel.activeBrowserState.value?.sessionId).toBe('private'))
    expect(f.panel.activeTab.value?.id).toBe(tabId('run'))
    f.scope.stop()
    f.panel.retainBrowserSession(original, browserAgentTabId('run'))
    expect([...f.sessions.keys()]).toEqual(['private'])
  })
})
