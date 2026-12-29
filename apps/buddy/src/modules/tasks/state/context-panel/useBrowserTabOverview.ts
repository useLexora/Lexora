import type { TaskResourcePanel } from './useTaskResourcePanel'
import type { BuddyTranslate } from '@/i18n/buddyI18n'
import type { DesktopBrowserGuestSurfaceHost } from '@/platform/browser/browserGuestSurface'
import { INCOGNITO_TAB_PREFIX } from '@buddy-shared/browser/browserDesktopApi'
import { computed, onScopeDispose, shallowRef } from 'vue'
import { browserTaskId } from '../../model/context-panel/browserTabRestore'
import { agentBrowserTab } from '../../model/context-panel/taskContextPanel'

export function useBrowserTabOverview(panel: TaskResourcePanel, guests: Pick<DesktopBrowserGuestSurfaceHost, 'presentations'>, t: BuddyTranslate) {
  const tasks = panel.browserTabTasks
  const lookup = shallowRef<ReadonlyMap<string, string | null>>(new Map())
  const navigation = new AbortController()
  onScopeDispose(() => navigation.abort())

  const tabs = computed(() => {
    const live = panel.browserGuestSnapshot.value
    const presentations = guests.presentations
    const browsers = panel.allTabs.value.filter(tab => tab.kind === 'browser')
    for (const [id, state] of Object.entries(panel.browserStates.value)) {
      if (state.background && state.owner && state.conversationId && !panel.hasTab(id))
        browsers.push(agentBrowserTab({ conversationId: state.conversationId, runId: state.owner.runId, tabId: state.owner.tabId }))
    }
    return browsers.flatMap((tab) => {
      if (tab.browserKey?.startsWith(INCOGNITO_TAB_PREFIX))
        return []
      const state = panel.browserStates.value[tab.id]
      if (state?.profileMode !== 'default' || (live && !live.some(guest => guest.sessionId === state.sessionId && (!guest.pageId || guest.pageId === state.pageId))))
        return []
      const { sessionId, pageId, documentVersion, controlEpoch } = state
      const location = presentations?.location(sessionId) ?? 'main'
      const moving = presentations?.isMoving(sessionId) ?? false
      const group = panel.groupOf(tab.id)
      const active = !state.background && (location === 'window' || ((group !== 'main' || panel.isOpen.value) && panel.groupActiveTab(group)?.id === tab.id))
      const taskId = browserTaskId(tab)
      const hiddenIndependent = group === 'main' && location === 'main' && (tab.scope === 'independent' || tab.scope === 'workspace')
        && !panel.tabs.value.some(item => item.id === tab.id)
      const taskTitle = taskId && (tasks?.title(taskId) ?? lookup.value.get(taskId))
      const owner = taskId
        ? taskTitle || `${t('desktop.tasks.untitled')} · ${taskId.slice(0, 8)}`
        : tab.scope.startsWith('draft:')
          ? `${t('desktop.tasks.newTask')} · ${tab.scope.slice(6, 14)}`
          : t('desktop.context.browserTabsIndependent')
      const working = state.controller === 'agent' || state.workState === 'working'
      const managed = !!state.owner || tab.browserKey?.startsWith('agent:')
      const control = working
        ? t('desktop.context.browserAgentControlling')
        : state.workState === 'user_controlled'
          ? t('desktop.context.browserManualMode')
          : managed ? t('desktop.context.browserTabsAgent') : t('desktop.context.browserTabsUser')
      const local = state.url.startsWith('file:')
      const host = local ? t('desktop.context.browserSecurityLocal') : URL.parse(state.url)?.host ?? ''
      const title = state.title.trim()
      const canClose = !moving && location === 'main' && !tab.pinned && !managed && !state.workState
        && state.controller === 'human' && !state.devToolsOpen
      return [{
        id: tab.id,
        scope: tab.scope,
        sessionId,
        pageId,
        documentVersion,
        controlEpoch,
        group,
        location,
        active,
        background: state.background,
        hiddenIndependent,
        moving,
        taskId,
        owner,
        working,
        control,
        pinned: tab.pinned,
        devToolsOpen: state.devToolsOpen,
        title: title && !/^(?:https?|file):/i.test(title) ? title : host || t('desktop.context.browserNewTab'),
        host,
        canClose,
      }]
    })
  })

  const missing = [...new Set(tabs.value.flatMap(({ taskId }) => taskId && tasks?.title(taskId) === undefined ? [taskId] : []))]
  if (tasks && missing.length) {
    void tasks.loadTitles(missing).then((titles) => {
      if (!navigation.signal.aborted)
        lookup.value = titles
    }).catch(() => {})
  }

  type Entry = typeof tabs.value[number]
  function current(target: Entry) {
    if (navigation.signal.aborted || panel.pendingTabClose(target.id) || !panel.isGroupAvailable(target.group))
      return
    return tabs.value.find(tab => tab.id === target.id && tab.scope === target.scope && tab.group === target.group
      && tab.sessionId === target.sessionId && tab.pageId === target.pageId && tab.location === target.location && !tab.moving)
  }

  async function locate(target: Entry) {
    const tab = current(target)
    if (!tab)
      return false
    const { id, scope, group, taskId, sessionId, pageId } = tab
    if (tab.location === 'window') {
      await guests.presentations?.move({ sessionId, pageId, destination: 'focus' })
      return true
    }
    if (tab.hiddenIndependent)
      return panel.revealIndependentBrowser(id, () => !!current(tab)?.hiddenIndependent)
    if (tab.background && (!await panel.revealAgentPage({ sessionId, pageId }) || !current(tab)))
      return false
    if (group === 'main' && !panel.tabs.value.some(item => item.id === id)) {
      if (!tasks)
        return false
      if (taskId)
        await tasks.revealTask(taskId, navigation.signal)
      else if (scope.startsWith('draft:'))
        await tasks.revealDraft(scope.slice(6), navigation.signal)
      if (!current(tab) || !panel.tabs.value.some(item => item.id === id))
        return false
    }
    panel.selectTab(id)
    if (group === 'main' && !panel.isOpen.value)
      await panel.openPanel()
    if (!current(tab) || panel.groupActiveTab(group)?.id !== id || (group === 'main' && !panel.isOpen.value))
      return false
    panel.focusGroup(group)
    panel.focusWindow(group)
    return true
  }

  function canConfirm(target: Entry) {
    const tab = current(target)
    return !!tab?.canClose && tab.controlEpoch === target.controlEpoch && tab.documentVersion === target.documentVersion
      && tab.active === target.active && tab.title === target.title && tab.host === target.host
  }

  async function close(target: Entry) {
    return canConfirm(target) && await panel.closeTab(target.id)
  }

  return { tabs, locate, canConfirm, close }
}

export type BrowserTabOverviewEntry = ReturnType<typeof useBrowserTabOverview>['tabs']['value'][number]
