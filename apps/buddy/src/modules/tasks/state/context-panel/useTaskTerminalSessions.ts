import type { DesktopTerminalApi, TerminalPresentation, TerminalTarget } from '@buddy-shared/terminal/desktopTerminal'
import type { ContextPanelScope, TaskContextTab, TaskTerminalContextTab } from '../../model/context-panel/taskContextPanel'
import type { UseTaskContextPanelOptions } from './typing'
import type { useTaskContextPanel } from './useTaskContextPanel'
import { linuxWorkspaceOf } from '@buddy-shared/spaces/linuxWorkspace'
import { onScopeDispose, shallowReactive } from 'vue'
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

export function useTaskTerminalSessions(options: {
  terminal: TerminalPanelPort
  context: ReturnType<typeof useTaskContextPanel>
  scopeSpaceIds: UseTaskContextPanelOptions['scopeSpaceIds']
  closingTabs: ReadonlyMap<string, Promise<boolean>>
}) {
  const { terminal: port, context, scopeSpaceIds: spaceIds, closingTabs: closing } = options
  const pending = new Set<{ scope: ContextPanelScope }>()
  const starting = shallowReactive(new Set<string>())
  onScopeDispose(() => {
    pending.clear()
    starting.clear()
  })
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

  function runtimeTargetFor(spaceId: string | null) {
    const space = context.fileSpaces.value.find(space => space.id === spaceId)
    const directory = space?.primaryDirectory
    if (space && directory && !directory.revokedAt && linuxWorkspaceOf(space))
      return { spaceId: space.id, directoryId: directory.id, revision: directory.revision }
  }

  function create(current: () => boolean, targetGroup: string) {
    const scope = context.scope.value
    const spaceId = spaceIds.value.get(scope) ?? null
    const runtimeTarget = runtimeTargetFor(spaceId)
    if (runtimeTarget) {
      context.registerTerminal({ kind: 'terminal', id: `terminal-setup:${crypto.randomUUID()}`, scope, sessionId: null, runtimeTarget }, current(), targetGroup)
      return
    }
    return launch(scope, spaceId, tab => context.registerTerminal(tab, current(), targetGroup))
  }

  async function restart(id: string) {
    const source = context.allTabs.value.find(tab => tab.id === id)
    if (source?.kind !== 'terminal' || !source.sessionId || source.runtimeTarget || starting.has(id) || closing.has(id))
      return
    starting.add(id)
    try {
      const snapshot = await port.api.snapshot(source.sessionId)
      if (snapshot?.exitCode === null || !starting.has(id) || closing.has(id))
        return
      const current = context.allTabs.value.find(tab => tab.id === id)
      if (current?.kind !== 'terminal' || current.sessionId !== source.sessionId)
        return
      const spaceId = spaceIds.value.get(current.scope) ?? null
      const target = runtimeTargetFor(spaceId)
      if (target)
        context.setTerminalRuntimeTarget(id, target)
      else
        await replace(current, spaceId)
    }
    catch (error) {
      port.onError(error)
    }
    finally {
      starting.delete(id)
    }
  }

  async function resume(tab: TaskTerminalContextTab) {
    const target = tab.runtimeTarget
    if (!target || starting.has(tab.id) || closing.has(tab.id) || !context.hasTab(tab.id))
      return
    starting.add(tab.id)
    try {
      const current = runtimeTargetFor(spaceIds.value.get(tab.scope) ?? null)
      if (current?.spaceId !== target.spaceId || current.directoryId !== target.directoryId || current.revision !== target.revision)
        return port.onError('directory')
      await replace(tab, target.spaceId)
    }
    finally {
      starting.delete(tab.id)
      if (context.hasTab(tab.id)) {
        if (tab.sessionId)
          context.setTerminalRuntimeTarget(tab.id, undefined)
        else
          context.closeTab(tab.id)
      }
    }
  }

  async function replace(source: TaskTerminalContextTab, spaceId: string | null) {
    const replaced = await launch(source.scope, spaceId, tab => !closing.has(source.id) && context.replaceTerminal(source.id, tab))
    if (replaced && source.sessionId)
      await release(source)
  }

  async function launch(scope: ContextPanelScope, spaceId: string | null, accept: (tab: TaskTerminalContextTab) => boolean) {
    const request = { scope }
    pending.add(request)
    try {
      const session = await port.api.create(targetFor(request.scope, spaceId))
      if (!session)
        return
      if (!pending.has(request)) {
        if ('id' in session)
          await port.api.close(session.id)
        return
      }
      if ('error' in session)
        return port.onError(session.error)
      if (accept(terminalTab(request.scope, session)))
        return true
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

  return { create, resume, restart, isStarting: (id: string) => starting.has(id), release, confirmTabs, confirmDiscard, discard, adoptDraft }
}
