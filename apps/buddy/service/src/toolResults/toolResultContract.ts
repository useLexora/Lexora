import { Type } from 'typebox'
import { z } from 'zod'
import { TEXT_MATERIAL_READ_DEFAULT_UNITS, TEXT_MATERIAL_READ_MAX_UNITS } from '../../../shared/conversation/textMaterialRead'
import { toPiToolGroup } from '../agent/extensions/piToolGroup'
import { LinuxWriteRecoveryError } from '../spaces/linuxBinaryWrite'

export const RESULT_TOOLS = toPiToolGroup({
  name: 'lexora_result',
  description: 'Reopen temporary tool results from this role and session branch without re-running the source tool.',
  tools: [{ name: 'read' }, { name: 'copy' }],
})

const resultId = Type.String({ pattern: '^result:[0-9a-f-]{36}$', description: 'Exact temporary resultId returned by a tool, never a path or URI.' })
export const resultReferenceFields = {
  resultId,
  kind: Type.Union([Type.Literal('text'), Type.Literal('image'), Type.Literal('binary')]),
  mimeType: Type.String(),
  sizeBytes: Type.Integer(),
  length: Type.Optional(Type.Integer()),
}
const pageFields = {
  text: Type.String(),
  range: Type.Object({ unit: Type.Literal('utf16'), start: Type.Integer(), end: Type.Integer() }),
  complete: Type.Boolean(),
  nextOffset: Type.Union([Type.Integer(), Type.Null()]),
}
export const desktopReadOutput = Type.Object({
  ...resultReferenceFields,
  ...Type.Partial(Type.Object(pageFields)).properties,
})
export const resultReadOutput = Type.Union([
  Type.Object({ ...resultReferenceFields, ...pageFields }),
  Type.Object({ type: Type.Literal('image'), data: Type.String(), mimeType: Type.String(), note: Type.Optional(Type.String()) }),
  Type.Object({ kind: Type.Literal('observation'), text: Type.String(), resultId: Type.Optional(resultId), nextOffset: Type.Optional(Type.Integer()) }),
])

export const resultReadParameters = Type.Object({
  resultId,
  offset: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: 'Text only. UTF-16 offset, initially 0. Use nextOffset to continue.' })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: TEXT_MATERIAL_READ_MAX_UNITS, description: `Text only. Maximum UTF-16 units, default ${TEXT_MATERIAL_READ_DEFAULT_UNITS}. A page can be shorter due to byte limits.` })),
  question: Type.Optional(Type.String({ minLength: 1, maxLength: 8192, description: 'Images only. Focused visual question for the configured image reader.' })),
}, { additionalProperties: false })

export const workspaceCopyReceipt = Type.Object({ path: Type.String(), sizeBytes: Type.Integer() })

export const resultCopyParameters = Type.Object({
  resultId,
  path: Type.String({ minLength: 1, maxLength: 4096, description: 'New Linux file in a permitted directory, for example output/report.pdf. The parent directory must exist.' }),
}, { additionalProperties: false })

export function toolResultError(error: unknown, fallback = 'TOOL_RESULT_FAILED') {
  const code = error instanceof Error ? 'code' in error ? error.code : error.message : null
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : fallback
}

export function workspaceCopyFailure(error: unknown, signal: AbortSignal, fallback?: string) {
  if (error instanceof LinuxWriteRecoveryError && z.uuidv4().safeParse(error.operationId).success)
    return error
  signal.throwIfAborted()
  return new Error(toolResultError(error, fallback))
}
