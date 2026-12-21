import type { DesktopTerminalApi, TerminalPresentation, TerminalTarget } from '@buddy-shared/terminal/desktopTerminal'
import type { ContextPanelScope, TaskContextTab, TaskTerminalContextTab } from '../../model/context-panel/taskContextPanel'
import type { useTaskContextPanel } from './useTaskContextPanel'
import { onScopeDispose } from 'vue'
import { taskContextPanelScope } from '../../model/context-panel/taskContextPanel'

export interface TerminalPanelPort {
  api: DesktopTerminalApi
  confirmClose: (count: number, windowId?: string) => Promise<boolean>
  onError: (error: unknown) => void
}

function targetFor(scope: ContextPanelScope, spaceId: string | null): TerminalTarget {
  if (scope.startsWith('task:'))
    return { kind: 'conversation', id: scope.slice(5) }
  if (scope.startsWith('draft:'))
    return { kind: 'draft', id: scope.slice(6), spaceId }
  return { kind: 'directory' }
}

function terminalTab(scope: ContextPanelScope, session: { id: string, cwd: string }): TaskTerminalContextTab {
  return { kind: 'terminal', id: `terminal:${session.id}`, sessionId: session.id, cwd: session.cwd, scope }
}

export function useTaskTerminalSessions(port: TerminalPanelPort, context: ReturnType<typeof useTaskContextPanel>) {
  const pending = new Set<{ scope: ContextPanelScope, groupId?: string }>()
  onScopeDispose(() => pending.clear())
  if (port.api.onPresentation)
    onScopeDispose(port.api.onPresentation(present))

  function present(event: TerminalPresentation) {
    const tab = terminalTab(taskContextPanelScope(event.conversationId), event)
    const existing = context.allTabs.value.find(item => item.id === tab.id)
    if (existing && (existing.kind !== 'terminal' || existing.scope !== tab.scope || existing.sessionId !== event.id))
      return
    if (event.action === 'close') {
      if (existing)
        context.closeTab(tab.id)
      return
    }
    context.presentTerminal(existing ?? tab)
  }

  async function create(spaceId: string | null, current: () => boolean, targetGroup?: string) {
    const request = { scope: context.scope.value, groupId: targetGroup }
    pending.add(request)
    try {
      const session = await port.api.create(targetFor(request.scope, spaceId))
      if (!session)
        return
      if ('error' in session)
        return port.onError(session.error)
      const tab = terminalTab(request.scope, session)
      if (!pending.has(request) || !context.registerTerminal(tab, current(), request.groupId))
        await port.api.close(session.id)
    }
    catch (error) {
      port.onError(error)
    }
    finally {
      pending.delete(request)
    }
  }

  async function release(tab: TaskTerminalContextTab) {
    try {
      await port.api.close(tab.sessionId)
      return true
    }
    catch (error) {
      port.onError(error)
      return false
    }
  }

  async function confirmTabs(tabs: readonly TaskContextTab[], windowId?: string) {
    const ids = tabs.flatMap(tab => tab.kind === 'terminal' ? [tab.sessionId] : [])
    try {
      const states = await Promise.all(ids.map(id => port.api.snapshot(id)))
      const count = states.filter(state => state?.exitCode === null).length
      return count === 0 || await port.confirmClose(count, windowId)
    }
    catch (error) {
      port.onError(error)
      return false
    }
  }

  function discard(scope: ContextPanelScope, removed: readonly TaskContextTab[]) {
    for (const request of pending) {
      if (request.scope === scope)
        pending.delete(request)
    }
    const ids = removed.flatMap(tab => tab.kind === 'terminal' ? [tab.sessionId] : [])
    return () => Promise.all(ids.map(id => port.api.close(id)))
  }

  function adoptDraft(id: string, conversationId: string) {
    for (const request of pending) {
      if (request.scope === `draft:${id}`)
        request.scope = `task:${conversationId}`
    }
  }

  function confirmDiscard(scope: ContextPanelScope, windowId?: string) {
    return confirmTabs(context.allTabs.value.filter(tab => tab.scope === scope), windowId)
  }

  return { create, release, confirmTabs, confirmDiscard, discard, adoptDraft }
}
