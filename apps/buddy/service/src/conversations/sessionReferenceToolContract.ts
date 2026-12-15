import type { Static } from 'typebox'
import type { BuddySettings } from '../../../shared/buddies/buddySettings'
import type { BuddyToolPresentation } from '../../../shared/runs/runEventPresentation'
import type { CreateBuddyToolPresentationInput } from '../events/toolPresentationSupport'
import { Type } from 'typebox'
import { redactSensitiveText } from '../../../shared/permissions/approvalReviewPayload'
import { toolCatalogId } from '../agent/extensions/discovery/toolCatalog'
import { toPiToolGroup } from '../agent/extensions/piToolGroup'
import { boundedToolPreview, readOptionalString, readRecord, readToolDetails, readToolOutput } from '../events/toolPresentationSupport'

export const SESSION_TOOLS = toPiToolGroup({ name: 'lexora_session', description: 'Search and read user-referenced task materials on the accepted conversation branch, including bounded reference chains.', tools: [{ name: 'search' }, { name: 'read' }] })

export const SESSION_TOOL_SOURCE = { kind: 'builtin', id: 'session_reference', title: 'Referenced tasks' } as const

export function canReadSessionReferences(selection: BuddySettings['tools']): boolean {
  return selection.mode === 'all' || (selection.mode === 'selected'
    && Object.values(SESSION_TOOLS).every(tool => selection.ids.includes(toolCatalogId(SESSION_TOOL_SOURCE, tool))))
}

export const SESSION_SEARCH_TOOL = SESSION_TOOLS.search.name
export const SESSION_READ_TOOL = SESSION_TOOLS.read.name

const id = Type.String({ minLength: 1, maxLength: 128 })
export const sessionReferenceSourceSchema = Type.Union([
  Type.Object({ kind: Type.Literal('message'), messageId: id }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal('resource'), messageId: id, resourceId: id }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal('attachment'), messageId: id, attachmentId: id }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal('artifact'), artifactId: id }, { additionalProperties: false }),
])
export type SessionReferenceSource = Static<typeof sessionReferenceSourceSchema>

export const sessionSearchParameters = Type.Object({
  sessionId: Type.Optional(Type.String({ minLength: 1, maxLength: 128, description: 'ID of a user-referenced task. Call with no arguments to discover direct references; follow references returned in historical messages to reach earlier tasks.' })),
  branchId: Type.Optional(Type.String({ minLength: 1, maxLength: 128, description: 'Branch ID returned by an earlier search. Supply it when continuing that search; a changed branch requires a new authorized search.' })),
  query: Type.Optional(Type.String({ minLength: 1, maxLength: 500, description: 'Case-insensitive literal keywords in messages, host failure metadata (e.g. failed or an error code), or resource names and paths. Separate keywords with whitespace; all must occur. Preserve paths and code identifiers. Use concise keywords, not a natural-language question. Omit to browse recent messages and the resource catalogue. Does not search inside files.' })),
  kind: Type.Optional(Type.Union([Type.Literal('all'), Type.Literal('messages'), Type.Literal('resources')], { description: 'Defaults to all. Select a kind when continuing its results.' })),
  messageOffset: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: 'How many of the newest messages earlier searches already covered. 0 (or omit) for a new search; nextMessageOffset from the previous message search to continue.' })),
  resourceOffset: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: 'How many resources earlier searches already covered. 0 (or omit) for a new search; nextResourceOffset from the previous resource search to continue.' })),
}, { additionalProperties: false })

export const sessionReadParameters = Type.Object({
  sessionId: Type.String({ minLength: 1, maxLength: 128, description: 'ID of a user-referenced task discovered through search or a structured reference in historical messages.' }),
  branchId: Type.Optional(Type.String({ minLength: 1, maxLength: 128, description: 'Branch ID returned by search. Supply it to prevent reading a source from another branch.' })),
  source: sessionReferenceSourceSchema,
  offset: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: 'Zero-based text offset. Use nextOffset to continue reading the same source.' })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 16000, description: 'Maximum text characters returned, default 12000.' })),
}, { additionalProperties: false })

export const sessionSnapshotSearchParameters = Type.Object({
  ...sessionSearchParameters.properties,
  query: Type.Optional(Type.String({ minLength: 1, maxLength: 500, description: 'Case-insensitive keywords in referenced messages, failure metadata or saved resource names. Omit to browse. Does not search inside files.' })),
}, { additionalProperties: false })

export function createSessionReferenceToolPresentation(input: CreateBuddyToolPresentationInput): BuddyToolPresentation | null {
  if (input.toolName !== SESSION_SEARCH_TOOL && input.toolName !== SESSION_READ_TOOL)
    return null
  const args = readRecord(input.arguments)
  const details = readToolDetails(input.result)
  return {
    card: 'session',
    sessionId: readOptionalString(args, 'sessionId')?.slice(0, 128) ?? null,
    title: readOptionalString(details, 'title')?.slice(0, 200) ?? null,
    target: readOptionalString(details, 'target')?.slice(0, 4096) ?? readOptionalString(args, 'query')?.slice(0, 500) ?? null,
    description: null,
    ...boundedToolPreview(readOptionalString(details, 'preview')
      ? redactSensitiveText(readOptionalString(details, 'preview')!)
      : readToolOutput(input.result)),
  }
}
