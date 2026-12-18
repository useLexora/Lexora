import type { BuddySettings } from '../../../shared/buddies/buddySettings'
import { Type } from 'typebox'
import { TEXT_MATERIAL_READ_DEFAULT_UNITS, TEXT_MATERIAL_READ_MAX_BYTES, TEXT_MATERIAL_READ_MAX_UNITS } from '../../../shared/conversation/textMaterialRead'
import { toolCatalogId } from '../agent/extensions/discovery/toolCatalog'
import { toPiToolGroup } from '../agent/extensions/piToolGroup'

export const REFERENCE_TOOLS = toPiToolGroup({ name: 'lexora_reference', description: 'Access saved snapshots and version-bound desktop files attached to accepted user messages on this branch.', tools: [{ name: 'list' }, { name: 'read' }, { name: 'archive' }, { name: 'materialize' }] })
export const REFERENCE_TOOL_SOURCE = { kind: 'builtin', id: 'reference_snapshot', title: 'Saved references' } as const

export function canReadReferenceSnapshots(selection: BuddySettings['tools']): boolean {
  return selection.mode === 'all' || (selection.mode === 'selected'
    && [REFERENCE_TOOLS.list, REFERENCE_TOOLS.read].every(tool => selection.ids.includes(toolCatalogId(REFERENCE_TOOL_SOURCE, tool))))
}

const identity = Type.String({ minLength: 1, maxLength: 128 })
const offset = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })
export const referenceListParameters = Type.Object({
  sourceMessageId: Type.Optional(identity),
  offset: Type.Optional(offset),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50, description: 'Maximum references, default 20. Use nextOffset to continue.' })),
}, { additionalProperties: false })

export const referenceIdentityFields = { sourceMessageId: identity, referenceId: identity }

export const referenceArchiveParameters = Type.Object({
  ...referenceIdentityFields,
  operation: Type.Union([Type.Literal('list'), Type.Literal('read'), Type.Literal('search')]),
  memberId: Type.Optional(Type.String({ pattern: '^entry-[0-9]{1,5}$', description: 'Required for read, optional for search within one member. Use a memberId from this archive.' })),
  query: Type.Optional(Type.String({ minLength: 1, maxLength: 128, description: 'Search only. A nonblank case-sensitive literal.' })),
  textOffset: Type.Optional(Type.Integer({ minimum: 0, maximum: 2097152, description: 'Search only. Continue at nextTextOffset within the first member of the page.' })),
  offset: Type.Optional(offset),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: TEXT_MATERIAL_READ_MAX_UNITS, description: 'Maximum entries (list, capped at 50), matches (search, capped at 30) or UTF-16 units (read).' })),
}, { additionalProperties: false })

export const referenceMaterializeParameters = Type.Object({
  ...referenceIdentityFields,
  path: Type.String({ minLength: 1, maxLength: 4096, description: 'New file in the authorized Linux workspace, e.g. inputs/report.pdf. Existing files are never replaced.' }),
}, { additionalProperties: false })

export const referenceReadParameters = Type.Object({
  referenceId: identity,
  sourceMessageId: Type.String({ minLength: 1, maxLength: 128, description: 'User message that carries the saved reference, not the original quoted message.' }),
  kind: Type.Union([Type.Literal('message'), Type.Literal('resource'), Type.Literal('attachment')]),
  offset: Type.Optional(offset),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: TEXT_MATERIAL_READ_MAX_UNITS, description: `Maximum UTF-16 text units, default ${TEXT_MATERIAL_READ_DEFAULT_UNITS}. Pages are also bounded to ${TEXT_MATERIAL_READ_MAX_BYTES} UTF-8 bytes including JSON string escaping and never split a surrogate pair. Use nextOffset to continue the same reference. On READ_SEEK_LIMIT repeat the same offset.` })),
}, { additionalProperties: false })
