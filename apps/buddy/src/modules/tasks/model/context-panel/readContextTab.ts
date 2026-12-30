import type { ContextPanelSelectionScope, TaskContextTab } from './taskContextPanel'
import { artifactSchema } from '@buddy-shared/artifacts/artifactApi'
import { INCOGNITO_TAB_PREFIX } from '@buddy-shared/browser/browserDesktopApi'
import { browserEnsureSessionInputSchema } from '@buddy-shared/browser/browserDesktopSchemas'
import { changeSetSummarySchema } from '@buddy-shared/changes/changeApi'
import { contextPanelSourceSchema } from '@buddy-shared/context-panel/contextPanel'
import { spaceFileTargetSchema } from '@buddy-shared/spaces/spaceFileApi'
import { workspaceRelativePathSchema } from '@buddy-shared/spaces/workspaceProgram'
import { z } from 'zod'
import { browserRestoreSchema, browserTaskId } from './browserTabRestore'
import { fileTreeViewSchema } from './fileTreeView'
import { browserTabId } from './taskContextPanel'

const identity = z.string().min(1).max(256)
const filePath = z.union([z.literal(''), workspaceRelativePathSchema])
const scopeSchema = z.union([z.literal('independent'), z.literal('workspace'), z.templateLiteral(['task:', z.string().min(1)]), z.templateLiteral(['draft:', z.string().min(1)])])
const selectionSchema = z.tuple([z.union([scopeSchema, z.templateLiteral(['space:', z.string().min(1)])]), identity])
const base = z.object({ id: identity, scope: scopeSchema, source: contextPanelSourceSchema.optional(), pinned: z.boolean().optional() })
const tabSchema = z.discriminatedUnion('kind', [
  z.object({ id: identity, scope: scopeSchema, pinned: z.boolean().optional(), kind: z.literal('terminal'), sessionId: z.uuid() }),
  base.extend({ kind: z.literal('browser'), conversationId: identity.nullable(), browserKey: identity.optional(), restore: browserRestoreSchema.optional().catch(undefined) }),
  base.extend({
    kind: z.literal('files'),
    target: spaceFileTargetSchema.extend({ path: filePath }),
    documents: z.array(workspaceRelativePathSchema).optional().catch(undefined),
    treeTarget: z.object({ path: filePath, kind: z.enum(['file', 'directory']) }).optional().catch(undefined),
    treeView: fileTreeViewSchema.optional().catch(undefined),
    rootName: z.string(),
  }),
  base.extend({ kind: z.literal('artifact'), artifact: artifactSchema, label: z.string(), viewMode: z.enum(['preview', 'source']), providerId: z.string().optional() }),
  base.extend({ kind: z.literal('changes'), branchId: identity.nullable(), revision: z.string(), changeSet: changeSetSummarySchema.nullable(), conversationId: identity }),
  base.extend({ kind: z.literal('view'), viewId: identity, label: z.string(), dirty: z.boolean().optional() }),
])

export function readContextTab(value: unknown): TaskContextTab | null {
  const parsed = tabSchema.safeParse(value)
  if (!parsed.success || (parsed.data.kind === 'view' && parsed.data.viewId !== parsed.data.id))
    return null
  if (parsed.data.kind === 'terminal' && parsed.data.id !== `terminal:${parsed.data.sessionId}`)
    return null
  const tab = parsed.data
  if (tab.kind === 'browser') {
    if (typeof value === 'object' && value && 'profileId' in value && value.profileId != null)
      return null
    const session = browserEnsureSessionInputSchema.safeParse({ conversationId: tab.conversationId, tabId: tab.browserKey })
    if (!session.success || session.data.tabId?.startsWith('agent:') || session.data.tabId?.startsWith(INCOGNITO_TAB_PREFIX) || session.data.tabId !== tab.browserKey || session.data.conversationId !== tab.conversationId)
      return null
    if (tab.restore && (tab.id !== browserTabId(tab.conversationId, tab.browserKey)
      || (tab.restore.kind === 'file' && tab.restore.target.conversationId !== browserTaskId(tab))
      || (tab.restore.kind === 'artifact' && !tab.conversationId))) {
      return null
    }
  }
  return tab
}

export function readContextSelection(value: unknown): readonly [ContextPanelSelectionScope, string] | null {
  const parsed = selectionSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}
