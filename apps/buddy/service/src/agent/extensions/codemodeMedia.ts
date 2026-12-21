import type { BuddyToolClassificationResult } from '../../approvals/toolClassification'
import type { LocalMediaPaths } from '../../attachments/localMedia'
import { Type } from 'typebox'
import { createToolClassificationFailure } from '../../approvals/toolClassification'

export function mediaPathsSchema(kind: 'images' | 'files') {
  return Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 4096 }), {
    minItems: 1,
    maxItems: 8,
    description: `Local paths (absolute or workspace-relative) sent to the selected model after inline ${kind}. Up to 8 ${kind} combined; 10 MiB per local file, 32 MiB total local input.`,
  }))
}

export function classifyMediaPaths(input: LocalMediaPaths): BuddyToolClassificationResult {
  const paths: string[] = []
  for (const group of [input.imagePaths, input.filePaths]) {
    if (group === undefined)
      continue
    if (!Array.isArray(group) || !group.length || group.length > 8 || group.some(path => typeof path !== 'string' || !path.trim() || path.length > 4096 || path.includes('\0')))
      return createToolClassificationFailure('VALIDATION_FAILED')
    paths.push(...group)
  }
  return { access: 'read', paths: paths.map(path => ({ mode: 'existing', path })) }
}
