import type { DesktopContextPanelMode } from '@buddy-electron/shared/desktopApi'
import type { LocalArtifact } from '@buddy-shared/artifacts/artifactApi'
import type { LocalChangeSetSummary } from '@buddy-shared/changes/changeApi'
import type { ContextPanelSource } from '@buddy-shared/context-panel/contextPanel'
import type { TextComparison, WorkspaceComparison } from '@buddy-shared/extensions/extensionWorkspace'
import type { LocalRunOutput } from '@buddy-shared/runs/runApi'
import type { RepositoryGroup } from '@buddy-shared/spaces/repository'
import type { SpaceFileTarget } from '@buddy-shared/spaces/spaceFileApi'
import type { BrowserRestore } from './browserTabRestore'
import type { WorkbenchContextScope, WorkbenchLauncherIcon } from '@/workbench/common/workbench'
import { browserAgentTabId } from '@buddy-shared/browser/session'

export type ArtifactViewMode = 'preview' | 'source'
export type ContextPanelScope = WorkbenchContextScope
export type ContextPanelSelectionScope = ContextPanelScope | `space:${string}`

export function contextPanelSelectionScope(mode: DesktopContextPanelMode, scope: ContextPanelScope, spaceIds: ReadonlyMap<string, string | null>): ContextPanelSelectionScope {
  if (mode === 'independent')
    return 'independent'
  const spaceId = mode === 'space' ? spaceIds.get(scope) : null
  return spaceId ? `space:${spaceId}` : scope
}

interface ContextTabSource {
  pinned?: boolean
  scope: ContextPanelScope
  source?: ContextPanelSource
}

export interface TaskArtifactContextTab extends ContextTabSource {
  artifact: LocalArtifact
  id: string
  kind: 'artifact'
  label: string
  viewMode: ArtifactViewMode
  providerId?: string
}

export interface TaskChangesContextTab extends ContextTabSource {
  branchId: string | null
  revision: string
  changeSet: LocalChangeSetSummary | null
  conversationId: string
  id: string
  kind: 'changes'
}

export interface TaskTerminalContextTab extends ContextTabSource {
  kind: 'terminal'
  id: string
  sessionId: string | null
  runtimeTarget?: Omit<SpaceFileTarget, 'path'>
  cwd?: string
  background?: boolean
}

export interface TaskBrowserContextTab extends ContextTabSource {
  conversationId: string | null
  id: string
  kind: 'browser'
  browserKey?: string
  restore?: BrowserRestore
}

export type FileComparison = { viewId: string } & (
  | { path: string, group: RepositoryGroup, status?: 'deleted' | 'untracked' }
  | (WorkspaceComparison & { group: 'extension', read: () => Promise<TextComparison> })
)
export type FileDocument = string | FileComparison

export interface TaskFilesContextTab extends ContextTabSource {
  id: string
  kind: 'files'
  target: SpaceFileTarget
  documents?: readonly string[]
  comparisons?: { items: readonly FileComparison[], active?: FileComparison }
  selection?: { line: number, column: number, length?: number }
  treeTarget?: { path: string, kind: 'file' | 'directory' }
  rootName: string
}

export interface TaskViewContextTab extends ContextTabSource {
  dirty?: boolean
  id: string
  kind: 'view'
  viewId: string
  label: string
}

export interface ContextPanelGroupTarget { id: string, title: string }

export interface ContextPanelTab {
  movable?: boolean
  pinned?: boolean
  dirty?: boolean
  id: string
  title: string
  tooltip?: string
  icon: 'file' | 'folder' | 'changes' | 'browser' | 'terminal'
  launcherIcon?: WorkbenchLauncherIcon
  favicon?: string
  fileName?: string
}

export type TaskContextTab = TaskArtifactContextTab
  | TaskBrowserContextTab
  | TaskChangesContextTab
  | TaskFilesContextTab
  | TaskTerminalContextTab
  | TaskViewContextTab

export function spaceTaskArtifactTabs(
  outputs: ReadonlyArray<LocalRunOutput>,
): ReadonlyArray<TaskArtifactContextTab> {
  const artifacts = new Map<string, LocalArtifact>()
  for (const output of outputs) {
    for (const artifact of output.artifacts) {
      artifacts.set(artifact.artifactId, artifact)
    }
  }
  return [...artifacts.values()].map(artifact => ({
    artifact,
    scope: taskContextPanelScope(artifact.conversationId),
    id: artifactTabId(artifact.artifactId),
    kind: 'artifact',
    label: artifact.name,
    viewMode: 'preview',
  }))
}

export function artifactTabId(artifactId: string): string {
  return `artifact:${artifactId}`
}

export function spaceTaskBrowserTab(
  conversationId: string | null,
  browserKey?: string,
): TaskBrowserContextTab | null {
  return conversationId
    ? {
        conversationId,
        scope: taskContextPanelScope(conversationId),
        id: browserTabId(conversationId, browserKey),
        kind: 'browser',
        ...(browserKey && { browserKey }),
      }
    : null
}

export function agentBrowserTab(source: ContextPanelSource): TaskBrowserContextTab {
  const browserKey = browserAgentTabId(source.runId, source.tabId)
  return {
    conversationId: source.conversationId,
    scope: taskContextPanelScope(source.conversationId),
    id: browserTabId(source.conversationId, browserKey),
    kind: 'browser',
    browserKey,
    source,
  }
}

export function isAgentBrowserTab(tab: TaskContextTab): boolean {
  return tab.kind === 'browser' && !!tab.source && tab.browserKey === browserAgentTabId(tab.source.runId, tab.source.tabId)
}

export function browserTabId(conversationId: string | null, browserKey?: string): string {
  const prefix = conversationId === null ? 'browser:manual' : `browser:${conversationId}`
  return browserKey ? `${prefix}:${browserKey}` : prefix
}

export function changeTabId(conversationId: string): string {
  return `changes:${conversationId}`
}

export function taskContextPanelScope(conversationId: string): ContextPanelScope {
  return `task:${conversationId}`
}

export function contextTabSource(tab: TaskContextTab | null): ContextPanelSource | null {
  if (tab?.kind === 'browser' && tab.source)
    return { ...tab.source }
  const source = tab?.kind === 'artifact' ? tab.artifact : tab?.kind === 'changes' ? tab.changeSet ?? tab.source : tab?.source
  return source ? { conversationId: source.conversationId, runId: source.runId } : null
}
