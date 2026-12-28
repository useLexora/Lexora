import type { LocalConversationSummary } from '@buddy-shared/conversation/conversationApi'
import type { ResourceRef } from '@/workbench/common/workbench'
import { isLegacyDraftResource, parseTaskResource } from './taskResource'

export const DRAFT_PLACEHOLDER_PREFIX = 'draft:' as const

export function draftPlaceholderId(draftId: string): string {
  return `${DRAFT_PLACEHOLDER_PREFIX}${draftId}`
}

export function parseDraftPlaceholderId(id: string): string | null {
  return id.startsWith(DRAFT_PLACEHOLDER_PREFIX) ? id.slice(DRAFT_PLACEHOLDER_PREFIX.length) : null
}

export function isDraftPlaceholderId(id: string): boolean {
  return id.startsWith(DRAFT_PLACEHOLDER_PREFIX)
}

export function createDraftPlaceholderSummary(input: {
  draftId: string
  spaceId: string | null
  at?: string
}): LocalConversationSummary {
  const at = input.at ?? new Date().toISOString()
  return {
    id: draftPlaceholderId(input.draftId),
    buddyId: 'draft',
    activeBranchId: null,
    approvalPolicy: 'policy',
    createdAt: at,
    deletedAt: null,
    executionProfile: 'workspace_write',
    modelSelection: null,
    spaceId: input.spaceId,
    title: null,
    updatedAt: at,
    lastActivityAt: at,
    activity: 'idle',
    automationOccurrence: null,
  }
}

/** Open draft views that have not yet become real conversations. */
export function collectOpenDraftPlaceholders(
  views: Readonly<Record<string, { resource: ResourceRef, location?: string }>>,
): LocalConversationSummary[] {
  const seen = new Set<string>()
  const placeholders: LocalConversationSummary[] = []
  for (const view of Object.values(views)) {
    if (view.location !== undefined && view.location !== 'main')
      continue
    const resource = parseTaskResource(view.resource)
    if (!resource || resource.scheme !== 'draft' || isLegacyDraftResource(resource) || seen.has(resource.id))
      continue
    seen.add(resource.id)
    placeholders.push(createDraftPlaceholderSummary({
      draftId: resource.id,
      spaceId: resource.data.spaceId,
    }))
  }
  return placeholders
}

export function mergeDraftPlaceholders(
  tasks: ReadonlyArray<LocalConversationSummary>,
  placeholders: ReadonlyArray<LocalConversationSummary>,
): LocalConversationSummary[] {
  if (!placeholders.length)
    return [...tasks]
  const ids = new Set(tasks.map(task => task.id))
  return [...placeholders.filter(task => !ids.has(task.id)), ...tasks]
}
