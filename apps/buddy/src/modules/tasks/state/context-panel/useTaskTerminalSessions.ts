import type { DesktopTerminalApi, TerminalPresentation, TerminalTarget } from '@buddy-shared/terminal/desktopTerminal'
import type { ContextPanelScope, TaskContextTab, TaskTerminalContextTab } from '../../model/context-panel/taskContextPanel'
import type { useTaskContextPanel } from './useTaskContextPanel'
import { linuxWorkspaceOf } from '@buddy-shared/spaces/linuxWorkspace'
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

  function create(spaceId: string | null, current: () => boolean, targetGroup?: string) {
    const space = context.fileSpaces.value.find(space => space.id === spaceId)
    const directory = space?.primaryDirectory
    if (space && directory && !directory.revokedAt && linuxWorkspaceOf(space)) {
      context.registerTerminal({
        kind: 'terminal',
        id: `terminal-setup:${crypto.randomUUID()}`,
        scope: context.scope.value,
        sessionId: null,
        runtimeTarget: { spaceId: space.id, directoryId: directory.id, revision: directory.revision },
      }, current(), targetGroup)
      return
    }
    return launch(spaceId, current, targetGroup)
  }

  const starting = new Set<string>()
  async function resume(tab: TaskTerminalContextTab) {
    const target = tab.runtimeTarget
    if (!target || starting.has(tab.id) || !context.hasTab(tab.id))
      return
    const directory = context.fileSpaces.value.find(space => space.id === target.spaceId)?.primaryDirectory
    if (directory?.id !== target.directoryId || directory.revision !== target.revision || directory.revokedAt) {
      context.closeTab(tab.id)
      return port.onError('directory')
    }
    starting.add(tab.id)
    try {
      await launch(target.spaceId, () => context.groupActiveTab(context.groupOf(tab.id))?.id === tab.id, context.groupOf(tab.id), tab)
    }
    finally {
      starting.delete(tab.id)
      context.closeTab(tab.id)
    }
  }

  async function launch(spaceId: string | null, current: () => boolean, targetGroup?: string, setup?: TaskTerminalContextTab) {
    const request = { scope: setup?.scope ?? context.scope.value, groupId: targetGroup }
    pending.add(request)
    try {
      const session = await port.api.create(targetFor(request.scope, spaceId))
      if (!session)
        return
      if (!pending.has(request) || (setup && !context.hasTab(setup.id))) {
        if ('id' in session)
          await port.api.close(session.id)
        return
      }
      if ('error' in session)
        return port.onError(session.error)
      const tab = terminalTab(request.scope, session)
      if (!context.registerTerminal(tab, current(), setup ? context.groupOf(setup.id) : request.groupId))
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
    if (!tab.sessionId)
      return true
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
    const ids = tabs.flatMap(tab => tab.kind === 'terminal' && tab.sessionId ? [tab.sessionId] : [])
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
    const ids = removed.flatMap(tab => tab.kind === 'terminal' && tab.sessionId ? [tab.sessionId] : [])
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

  return { create, resume, release, confirmTabs, confirmDiscard, discard, adoptDraft }
}
