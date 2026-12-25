import type { EditToolDetails, EditToolInput, ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { MutationCoordinator } from '../../changes/MutationCoordinator'
import type { FileResourceCoordinator } from '../../files/FileResourceCoordinator'
import type { BuddyInProcessExtension } from './BuddyInProcessExtension'
import { Type } from 'typebox'
import { Check } from 'typebox/value'
import { filePaths } from '../../../../platform/filesystem/filePaths'
import { loadBinding } from '../native/binding'

export const FILE_MUTATION_EXTENSION = 'lexora-file-mutation'

const change = Type.Object({
  oldText: Type.String({ description: 'Exact text for one targeted replacement. It must be unique in the original file and must not overlap with any other edits[].oldText in the same call.' }),
  newText: Type.String({ description: 'Replacement text for this targeted edit.' }),
})
const editParameters = Type.Object({
  path: Type.String({ description: 'Path to the file to edit (relative or absolute)' }),
  edits: Type.Array(change, { description: 'One or more targeted replacements. Each edit is matched against the original file, not incrementally. Do not include overlapping or nested edits. If two changes touch the same block or nearby lines, merge them into one edit instead.' }),
})
const writeParameters = Type.Object({
  path: Type.String({ description: 'Path to the file to write (relative or absolute)' }),
  content: Type.String({ description: 'Content to write to the file' }),
})

function prepareEdits(args: unknown): EditToolInput {
  if (!args || typeof args !== 'object')
    throw new Error('Invalid edit request')
  const { oldText, newText, ...input } = args as Record<string, unknown>
  let edits = input.edits
  if (typeof edits === 'string') {
    try {
      edits = JSON.parse(edits)
    }
    catch { /* Schema validation reports invalid tool input. */ }
  }
  if (Check(change, edits))
    edits = [edits]
  if (typeof oldText === 'string' && typeof newText === 'string' && !Array.isArray(edits))
    edits = [{ oldText, newText }]
  const result = { ...input, edits }
  if (!Check(editParameters, result))
    throw new Error('Invalid edit request')
  return result
}

function requireLease(): never {
  throw new Error('FILE_LEASE_INVALID')
}

// Declarations are shared by local and remote workspaces. A session without
// the corresponding capability cannot fall through to raw filesystem writes.
export const editTool: ToolDefinition<typeof editParameters, EditToolDetails | undefined> = {
  name: 'edit',
  label: 'edit',
  description: 'Edit a single file using exact text replacement. Every edits[].oldText must match a unique, non-overlapping region of the original file. If two changes affect the same block or nearby lines, merge them into one edit instead of emitting overlapping edits. Do not include large unchanged regions just to connect distant changes.',
  promptSnippet: 'Make precise file edits with exact text replacement, including multiple disjoint edits in one call',
  promptGuidelines: [
    'Use edit for targeted changes. Batch changes to one file in a single call.',
    'Each edits[].oldText must exactly and uniquely match the original file. Keep matches short and non-overlapping; merge nearby changes without including large unchanged regions.',
  ],
  parameters: editParameters,
  constrainedSampling: { type: 'json_schema', strict: 'prefer' },
  prepareArguments: prepareEdits,
  execute: requireLease,
}
export const writeTool: ToolDefinition<typeof writeParameters, undefined> = {
  name: 'write',
  label: 'write',
  description: 'Write content to a file. Creates the file if it doesn\'t exist, overwrites if it does. Automatically creates parent directories.',
  promptSnippet: 'Create or overwrite files',
  promptGuidelines: ['Use write only for new files or complete rewrites.'],
  parameters: writeParameters,
  constrainedSampling: { type: 'json_schema', strict: 'prefer' },
  execute: requireLease,
}

export function createFileMutationExtension(cwd: string, files: FileResourceCoordinator, mutations: MutationCoordinator): BuddyInProcessExtension {
  const invocation = () => mutations.getCurrentInvocation()?.invocationId ?? requireLease()
  return {
    name: FILE_MUTATION_EXTENSION,
    factory(pi) {
      pi.registerTool({
        ...editTool,
        async execute(_id, input, signal, _update, context) {
          signal?.throwIfAborted()
          const owner = invocation()
          const path = filePaths.resolveInput(input.path, context.cwd || cwd)
          const snapshot = await files.read(owner, path, signal)
          signal?.throwIfAborted()
          const { text, details } = loadBinding().editText(input.path, snapshot.text, input.edits)
          await files.write(owner, path, text, snapshot.etag, signal)
          signal?.throwIfAborted()
          return { content: [{ type: 'text', text: `Successfully replaced ${input.edits.length} block(s) in ${input.path}.` }], details }
        },
      })
      pi.registerTool({
        ...writeTool,
        async execute(_id, input, signal, _update, context) {
          signal?.throwIfAborted()
          await files.write(invocation(), filePaths.resolveInput(input.path, context.cwd || cwd), input.content, undefined, signal)
          signal?.throwIfAborted()
          return { content: [{ type: 'text', text: `Successfully wrote to ${input.path}` }], details: undefined }
        },
      })
    },
  }
}
