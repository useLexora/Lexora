import type { DesktopBrowserApi, DesktopBrowserState } from '@buddy-electron/shared/desktopApi'
import type { DesktopBrowserPageIdentity } from '@buddy-shared/browser/browserDesktopApi'
import type { BrowserLocalRestore } from '../../model/context-panel/browserTabRestore'
import type { TaskBrowserContextTab } from '../../model/context-panel/taskContextPanel'
import type { useTaskContextPanel } from './useTaskContextPanel'
import type { BrowserGuestCatalog } from '@/platform/browser/BrowserGuestCatalog'
import { browserAgentTabId } from '@buddy-shared/browser/session'
import { onScopeDispose, readonly, shallowRef, watch } from 'vue'
import { browserTaskId } from '../../model/context-panel/browserTabRestore'
import { browserTabId, isAgentBrowserTab, taskContextPanelScope } from '../../model/context-panel/taskContextPanel'

export function useTaskBrowserSessions(options: {
  browser: Pick<DesktopBrowserApi, 'setManualTabTask' | 'navigate' | 'openFile' | 'openArtifact' | 'ensureSession' | 'close' | 'onStateChanged' | 'onChildTabOpened' | 'onDetachedPageClosed' | 'revealAgentPage'>
  guestCatalog: BrowserGuestCatalog
  context: Pick<ReturnType<typeof useTaskContextPanel>, 'hasTab' | 'resolveScope' | 'rememberBrowserFile' | 'registerAgentBrowser' | 'registerChildBrowser' | 'closeTab' | 'allTabs'>
  closingTabs: ReadonlyMap<string, Promise<boolean>>
  onError: (error?: unknown) => void
}) {
  const { context: taskContext, closingTabs } = options
  const browserStates = shallowRef<Readonly<Record<string, DesktopBrowserState>>>({})
  const pendingSessions = new Map<string, Promise<DesktopBrowserState>>()
  const pendingAgentStates = new Map<string, DesktopBrowserState>()
  watch(() => {
    const tasks = new Map<string, string>()
    for (const tab of taskContext.allTabs.value) {
      if (tab.kind !== 'browser' || tab.conversationId !== null || !tab.scope.startsWith('task:'))
        continue
      const session = browserStates.value[tab.id]
      if (session)
        tasks.set(session.sessionId, tab.scope.slice('task:'.length))
    }
    return tasks
  }, (tasks, previous) => {
    for (const [sessionId, conversationId] of tasks) {
      if (previous?.get(sessionId) !== conversationId)
        void options.browser.setManualTabTask(sessionId, conversationId).catch(options.onError)
    }
  })
  let guestRevision = 0
  let refreshingGuests: Promise<void> | undefined
  let disposed = false
  function updateBrowserState(state: DesktopBrowserState) {
    if (disposed)
      return
    const entry = Object.entries(browserStates.value).find(([, previous]) => previous.sessionId === state.sessionId)
    if (!entry)
      return
    const [id, previous] = entry
    if (state.owner && (previous.pageId !== state.pageId || !!previous.background !== !!state.background))
      return
    browserStates.value = { ...browserStates.value, [id]: state }
  }
  const stopBrowserState = options.browser.onStateChanged((state) => {
    if (disposed)
      return
    if (state.owner && state.conversationId) {
      const id = browserTabId(state.conversationId, browserAgentTabId(state.owner.runId, state.owner.tabId))
      const current = browserStates.value[id]
      const latest = pendingAgentStates.get(state.sessionId) ?? current
      if (closingTabs.has(id) || (state.background && latest?.sessionId === state.sessionId && latest.pageId === state.pageId && !latest.background))
        return
      if (current?.sessionId !== state.sessionId || current.pageId !== state.pageId || (current.background && !state.background)) {
        pendingAgentStates.set(state.sessionId, state)
        void scheduleGuestRefresh()
        return
      }
    }
    updateBrowserState(state)
  })
  function findPageTab({ sessionId, pageId }: DesktopBrowserPageIdentity) {
    return Object.entries(browserStates.value).find(([, state]) => state.sessionId === sessionId && state.pageId === pageId)?.[0]
  }
  const stopChildTab = options.browser.onChildTabOpened(({ source, state, browserKey, background }) => {
    if (browserStates.value[browserTabId(null, browserKey)]?.sessionId === state.sessionId)
      return
    const sourceId = findPageTab(source)
    if (disposed || !sourceId || closingTabs.has(sourceId) || !taskContext.registerChildBrowser(sourceId, browserKey, background)) {
      void options.browser.close(state.sessionId).catch(options.onError)
      return
    }
    retainBrowserSession(state, browserKey)
  })
  const stopDetachedClose = options.browser.onDetachedPageClosed((page) => {
    const pending = pendingAgentStates.get(page.sessionId)
    if (pending && pending.pageId !== page.pageId)
      return
    if (pendingAgentStates.delete(page.sessionId))
      void scheduleGuestRefresh()
    const id = findPageTab(page)
    if (!id)
      return
    if (taskContext.hasTab(id))
      taskContext.closeTab(id)
    browserStates.value = Object.fromEntries(Object.entries(browserStates.value).filter(([key]) => key !== id))
  })
  const stopBrowserGuests = options.guestCatalog.onChanged(scheduleGuestRefresh)
  watch(taskContext.allTabs, (tabs) => {
    if (tabs.some(tab => isAgentBrowserTab(tab) && (!browserStates.value[tab.id] || browserStates.value[tab.id]?.background) && !closingTabs.has(tab.id)))
      void scheduleGuestRefresh()
  })
  onScopeDispose(() => {
    stopBrowserState()
    stopBrowserGuests()
    stopChildTab()
    stopDetachedClose()
    disposed = true
    pendingAgentStates.clear()
    for (const [id, state] of Object.entries(browserStates.value)) {
      if (!state.owner && id !== browserTabId(state.conversationId) && !closingTabs.has(id))
        void options.browser.close(state.sessionId).catch(() => {})
    }
  })
  void scheduleGuestRefresh()

  function scheduleGuestRefresh() {
    guestRevision += 1
    if (!disposed)
      refreshingGuests ??= refreshAgentSessions()
    return refreshingGuests
  }

  async function refreshAgentSessions() {
    let revision = guestRevision
    try {
      do {
        revision = guestRevision
        const observed = Object.entries(browserStates.value)
        const unbound = taskContext.allTabs.value.filter(tab => isAgentBrowserTab(tab) && !browserStates.value[tab.id])
        const guests = await options.guestCatalog.refresh()
        if (disposed)
          return
        if (revision !== guestRevision)
          continue
        const recovered = await Promise.all(guests.map(async (guest) => {
          const { conversationId, owner, sessionId, pageId } = guest
          if (!owner || !conversationId || !taskContext.resolveScope(taskContextPanelScope(conversationId)))
            return null
          const key = browserAgentTabId(owner.runId, owner.tabId)
          const id = browserTabId(conversationId, key)
          if (closingTabs.has(id))
            return null
          const matches = (state?: DesktopBrowserState) => state?.sessionId === sessionId && (!pageId || state.pageId === pageId)
            && state.conversationId === conversationId && state.owner?.runId === owner.runId
            && state.owner.buddyId === owner.buddyId && state.owner.tabId === owner.tabId
          const pending = pendingAgentStates.get(sessionId)
          if (matches(pending))
            return pending
          const current = browserStates.value[id]
          if (matches(current) && !(current?.background && taskContext.hasTab(id)))
            return null
          const state = await requestBrowserSession(conversationId, key).catch(() => undefined)
          return matches(state) ? state : null
        }))
        if (disposed)
          return
        if (revision !== guestRevision)
          continue
        const live = new Set(guests.map(guest => guest.sessionId))
        for (const state of recovered) {
          if (!state?.owner || !state.conversationId || !taskContext.resolveScope(taskContextPanelScope(state.conversationId)))
            continue
          const id = browserTabId(state.conversationId, browserAgentTabId(state.owner.runId, state.owner.tabId))
          if (closingTabs.has(id))
            continue
          if (!state.background)
            taskContext.registerAgentBrowser({ conversationId: state.conversationId, runId: state.owner.runId, tabId: state.owner.tabId })
          else if (taskContext.hasTab(id))
            taskContext.closeTab(id)
          browserStates.value = { ...browserStates.value, [id]: state }
        }
        pendingAgentStates.clear()
        for (const tab of unbound) {
          if (browserStates.value[tab.id] || closingTabs.has(tab.id) || !taskContext.allTabs.value.includes(tab))
            continue
          if (!guests.some(guest => guest.owner && guest.conversationId && browserTabId(guest.conversationId, browserAgentTabId(guest.owner.runId, guest.owner.tabId)) === tab.id))
            taskContext.closeTab(tab.id)
        }
        for (const [id, state] of observed) {
          if (!state.owner || live.has(state.sessionId) || browserStates.value[id]?.sessionId !== state.sessionId || closingTabs.has(id))
            continue
          browserStates.value = Object.fromEntries(Object.entries(browserStates.value).filter(([key]) => key !== id))
          if (taskContext.hasTab(id))
            taskContext.closeTab(id)
        }
      } while (revision !== guestRevision)
    }
    catch {
      if (revision === guestRevision)
        pendingAgentStates.clear()
    }
    finally {
      refreshingGuests = undefined
      if (!disposed && revision !== guestRevision)
        refreshingGuests = refreshAgentSessions()
    }
  }

  async function revealAgentPage(page: DesktopBrowserPageIdentity) {
    const id = findPageTab(page)
    if (!id || disposed || closingTabs.has(id) || !browserStates.value[id]?.background)
      return false
    const isCurrent = () => !disposed && !closingTabs.has(id) && findPageTab(page) === id
    const next = await options.browser.revealAgentPage(page)
    if (!isCurrent() || next.background || !next.owner || next.sessionId !== page.sessionId || next.pageId !== page.pageId)
      return false
    if (browserStates.value[id]?.background) {
      if (!pendingAgentStates.has(page.sessionId))
        pendingAgentStates.set(page.sessionId, next)
      await scheduleGuestRefresh()
    }
    return isCurrent() && !browserStates.value[id]?.background && taskContext.hasTab(id)
  }

  function retainBrowserSession(state: DesktopBrowserState, key?: string) {
    const id = browserTabId(state.conversationId, state.owner ? browserAgentTabId(state.owner.runId, state.owner.tabId) : key)
    if (disposed || !taskContext.hasTab(id)) {
      if (key && !state.owner && !closingTabs.has(id)) {
        void options.browser.close(state.sessionId).catch(() => {
          if (!disposed)
            options.onError()
        })
      }
      return
    }
    if (state.owner) {
      if (browserStates.value[id]?.sessionId !== state.sessionId && !closingTabs.has(id)) {
        pendingAgentStates.set(state.sessionId, state)
        void scheduleGuestRefresh()
      }
    }
    else if (!browserStates.value[id] || browserStates.value[id].sessionId !== state.sessionId) {
      browserStates.value = { ...browserStates.value, [id]: state }
    }
  }

  async function openLocal(sessionId: string, source: Exclude<BrowserLocalRestore, { kind: 'selection' }>) {
    const next = source.kind === 'artifact'
      ? await options.browser.openArtifact(sessionId, source.artifactId)
      : await options.browser.openFile(sessionId, { conversationId: source.target.conversationId, path: source.target.path })
    rememberLocal(next, source)
    return next
  }

  function rememberLocal(state: DesktopBrowserState, source: BrowserLocalRestore) {
    const id = findPageTab(state)
    if (id && !disposed && !closingTabs.has(id) && state.profileMode === 'default' && state.url.startsWith('file:'))
      taskContext.rememberBrowserFile(id, { ...source, title: state.title })
  }

  async function restorePage(tab: TaskBrowserContextTab, state: DesktopBrowserState) {
    const { id, restore } = tab
    if (!restore || restore.kind === 'selection' || state.owner || state.profileMode !== 'default'
      || state.status !== 'idle' || state.url !== 'about:blank' || state.pendingUrl
      || disposed || closingTabs.has(id) || !taskContext.hasTab(id)) {
      return state
    }
    retainBrowserSession(state, tab.browserKey)
    try {
      if (restore.kind === 'web')
        return await options.browser.navigate(state.sessionId, restore.url)
      if (restore.kind === 'file' && !tab.conversationId)
        await options.browser.setManualTabTask(state.sessionId, restore.target.conversationId)
      if (disposed || closingTabs.has(id) || !taskContext.hasTab(id))
        return state
      return await openLocal(state.sessionId, restore)
    }
    catch (error) {
      const latest = browserStates.value[id]
      if (!disposed && latest?.sessionId === state.sessionId && !closingTabs.has(id) && latest.status !== 'error')
        options.onError(error)
      return latest ?? state
    }
  }

  function ensureBrowserSession(conversationId: string | null, key?: string, restore = true): Promise<DesktopBrowserState> {
    const id = browserTabId(conversationId, key)
    const tab = taskContext.allTabs.value.find(tab => tab.id === id)
    if (disposed || tab?.kind !== 'browser')
      return Promise.reject(new Error('BROWSER_TAB_CLOSED'))
    return requestBrowserSession(conversationId, key, tab, restore && !browserStates.value[id])
  }

  function requestBrowserSession(conversationId: string | null, key?: string, tab?: TaskBrowserContextTab, restore = false): Promise<DesktopBrowserState> {
    const id = browserTabId(conversationId, key)
    const pending = pendingSessions.get(id)
    if (pending)
      return pending
    const taskId = tab && !conversationId ? browserTaskId(tab) ?? undefined : undefined
    const session = taskId
      ? options.browser.ensureSession(conversationId, key, taskId)
      : options.browser.ensureSession(conversationId, key)
    const ready = restore && tab?.restore ? session.then(state => restorePage(tab, state)) : session
    const request = ready.finally(() => {
      if (pendingSessions.get(id) === request)
        pendingSessions.delete(id)
    })
    pendingSessions.set(id, request)
    return request
  }

  async function close(tab: TaskBrowserContextTab): Promise<boolean> {
    const tabId = tab.id
    try {
      const session = pendingSessions.get(tab.id) ?? browserStates.value[tab.id]
        ?? (!tab.browserKey || isAgentBrowserTab(tab) ? ensureBrowserSession(tab.conversationId, tab.browserKey, false) : null)
      if (session) {
        const state = await session
        const current = taskContext.allTabs.value.find(item => item.id === tabId)
        if (current !== tab && (current || !tab.browserKey))
          return false
        if (current === tab)
          retainBrowserSession(state, tab.browserKey)
        await options.browser.close(state.sessionId)
        if (browserStates.value[tab.id]?.sessionId === state.sessionId)
          browserStates.value = Object.fromEntries(Object.entries(browserStates.value).filter(([id]) => id !== tab.id))
      }
    }
    catch (error) {
      if (!isAgentBrowserTab(tab) || !tab.source)
        return false
      const source = tab.source
      const revision = guestRevision
      try {
        const guests = await options.guestCatalog.refresh()
        if (revision !== guestRevision || guests.some(guest => guest.conversationId === source.conversationId && (source.tabId ? guest.owner?.tabId === source.tabId : guest.owner?.runId === source.runId))) {
          options.onError(error)
          return false
        }
      }
      catch (inspectionError) {
        options.onError(inspectionError)
        return false
      }
      for (const [sessionId, state] of pendingAgentStates) {
        if (state.conversationId === source.conversationId && (source.tabId ? state.owner?.tabId === source.tabId : state.owner?.runId === source.runId))
          pendingAgentStates.delete(sessionId)
      }
      browserStates.value = Object.fromEntries(Object.entries(browserStates.value).filter(([id]) => id !== tab.id))
    }
    return true
  }

  function detachTabs(removedIds: ReadonlySet<string>) {
    const sessions = Object.entries(browserStates.value).filter(([tabId]) => removedIds.has(tabId))
    browserStates.value = Object.fromEntries(Object.entries(browserStates.value).filter(([tabId]) => !removedIds.has(tabId)))
    return async () => {
      await Promise.all(sessions.map(([, state]) => options.browser.close(state.sessionId)))
    }
  }

  function discardConversation(id: string, removedIds: ReadonlySet<string>) {
    browserStates.value = Object.fromEntries(Object.entries(browserStates.value).filter(([tabId, state]) => {
      if (!removedIds.has(tabId) && state.conversationId !== id)
        return true
      if (state.conversationId === null)
        void options.browser.close(state.sessionId).catch(options.onError)
      return false
    }))
  }

  return { browserStates: readonly(browserStates), openLocal, rememberLocal, updateBrowserState, retainBrowserSession, ensureBrowserSession, revealAgentPage, close, detachTabs, discardConversation }
}
