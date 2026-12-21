import type { EditToolDetails, EditToolInput } from '@earendil-works/pi-coding-agent'
import type { LinuxSessionWorkspace } from '../../spaces/LinuxSessionWorkspace'
import type { BuddyInProcessExtension } from './BuddyInProcessExtension'
import { Buffer } from 'node:buffer'
import { createEditToolDefinition, createWriteToolDefinition, generateDiffString, generateUnifiedPatch } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { readTextMaterialPage } from '../../../../shared/conversation/textMaterialRead'

export const LINUX_FILE_EXTENSION = 'lexora-linux-files'
export const LINUX_FILE_TOOLS: readonly string[] = ['ls', 'read', 'grep', 'find', 'edit', 'write']

type Workspace = Pick<LinuxSessionWorkspace, 'list' | 'textPage' | 'grep' | 'find' | 'edit' | 'write'>

export function linuxToolOutputBytes(contextWindow = 24_576) {
  return Math.min(16_384, Math.max(2048, Math.floor(contextWindow / 3)))
}

export function createLinuxFileExtension(workspace: Workspace): BuddyInProcessExtension {
  const path = Type.String({ minLength: 1, description: 'Linux path, absolute or relative to the workspace directory.' })
  const search = {
    path: Type.Optional(path),
    pattern: Type.String({ minLength: 1, maxLength: 4096 }),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })),
  }
  return {
    name: LINUX_FILE_EXTENSION,
    factory(pi) {
      pi.registerTool({
        name: 'ls',
        label: 'List Linux directory',
        description: 'List a Linux workspace directory. Pass nextCursor as cursor to continue.',
        parameters: Type.Object({ path: Type.Optional(path), cursor: Type.Optional(Type.String({ maxLength: 512 })) }),
        async execute(_id, input, signal, _onUpdate, context) {
          signal?.throwIfAborted()
          const page = await workspace.list(input.path ?? '.', input.cursor)
          signal?.throwIfAborted()
          const maximum = linuxToolOutputBytes(context?.model?.contextWindow)
          const entries = page.entries.map(({ name, kind, unavailable }) => ({ name, kind, unavailable }))
          let nextCursor = page.nextCursor
          let size = 32
          for (const [index, entry] of entries.entries()) {
            size += Buffer.byteLength(JSON.stringify(entry)) + 1
            if (index && size + Buffer.byteLength(JSON.stringify(entry.name)) > maximum) {
              nextCursor = entries[index - 1]!.name
              entries.length = index
              break
            }
          }
          return { content: [{ type: 'text', text: JSON.stringify({ entries, nextCursor }) }], details: { nextCursor } }
        },
      })
      pi.registerTool({
        name: 'read',
        label: 'Read Linux file',
        description: 'Read a bounded page of UTF-8 or BOM-marked UTF-16 text in the Linux workspace. Continue with the exact next offset and cursor.',
        parameters: Type.Object({
          path,
          offset: Type.Optional(Type.Integer({ minimum: 1, description: 'First line, starting at 1.' })),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 2000 })),
          cursor: Type.Optional(Type.Integer({ minimum: 0, description: 'UTF-16 position within the offset line, starting at 0.' })),
        }),
        async execute(_id, input, signal, _onUpdate, context) {
          signal?.throwIfAborted()
          const { body, metadata } = await workspace.textPage(input.path, input, linuxToolOutputBytes(context?.model?.contextWindow) - 256, signal)
          signal?.throwIfAborted()
          const result = `${body}\n\n[read ${JSON.stringify(metadata)}]`
          return { content: [{ type: 'text', text: result }], structuredContent: result, details: { textMaterial: metadata, truncated: !metadata.complete } }
        },
      })
      pi.registerTool({
        name: 'grep',
        label: 'Search Linux file contents',
        description: 'Search text in a file or directory on the selected Linux target. The pattern is a regular expression unless literal is true. Paths in results are relative to the searched directory.',
        parameters: Type.Object({
          ...search,
          glob: Type.Optional(Type.String({ maxLength: 4096 })),
          ignoreCase: Type.Optional(Type.Boolean()),
          literal: Type.Optional(Type.Boolean()),
          context: Type.Optional(Type.Integer({ minimum: 0, maximum: 100 })),
        }),
        async execute(_id, { path = '.', limit = 100, ...query }, signal, _onUpdate, context) {
          signal?.throwIfAborted()
          const result = await workspace.grep(path, { ...query, limit }, signal)
          signal?.throwIfAborted()
          return searchResult(result, linuxToolOutputBytes(context?.model?.contextWindow))
        },
      })
      pi.registerTool({
        name: 'find',
        label: 'Find Linux files',
        description: 'Find paths by glob on the selected Linux target. Results are relative to the searched directory.',
        parameters: Type.Object(search),
        async execute(_id, { path = '.', pattern, limit = 1000 }, signal, _onUpdate, context) {
          signal?.throwIfAborted()
          const result = await workspace.find(path, { pattern, limit }, signal)
          signal?.throwIfAborted()
          return searchResult(result, linuxToolOutputBytes(context?.model?.contextWindow))
        },
      })
      pi.registerTool({
        ...createEditToolDefinition('/'),
        async execute(_id, input, signal) {
          signal?.throwIfAborted()
          let details: EditToolDetails | undefined
          await workspace.edit(input.path, (original) => {
            const updated = applyEdits(original, input.edits)
            if (original.length + updated.length <= 64 * 1024 && original.split('\n').length + updated.split('\n').length <= 4000)
              details = { ...generateDiffString(original, updated), patch: generateUnifiedPatch(input.path, original, updated) }
            return updated
          }, signal)
          return { content: [{ type: 'text', text: `Successfully replaced ${input.edits.length} block(s) in ${input.path}.` }], details }
        },
      })
      pi.registerTool({
        ...createWriteToolDefinition('/'),
        async execute(_id, input, signal) {
          signal?.throwIfAborted()
          await workspace.write(input.path, input.content, signal)
          return { content: [{ type: 'text', text: `Successfully wrote to ${input.path}` }], details: undefined }
        },
      })
    },
  }
}

function searchResult(result: { entries: string[], truncated: boolean }, budget: number) {
  const maxBytes = budget - 96
  const page = readTextMaterialPage(result.entries.join('\n'), { limit: maxBytes, maxBytes })
  const truncated = result.truncated || !page.complete
  const text = truncated ? `${page.text}\n[Search results truncated. Narrow the pattern or search path.]` : page.text || 'No matches found'
  return { content: [{ type: 'text' as const, text }], details: { truncated } }
}

function applyEdits(original: string, edits: EditToolInput['edits']) {
  if (!edits.length)
    throw new Error('Provide at least one replacement.')
  const source = original.replace(/^\uFEFF/, '')
  const normalize = (text: string) => text.replace(/\r\n?/g, '\n')
  const normalized = normalize(source)
  const replacements = edits.map(({ oldText, newText }) => {
    const needle = normalize(oldText)
    const start = normalized.indexOf(needle)
    if (!needle || start < 0 || normalized.includes(needle, start + 1))
      throw new Error('Each oldText must match exactly once in the original file.')
    return { start, end: start + needle.length, text: normalize(newText) }
  }).sort((a, b) => a.start - b.start)
  let extra = 0
  let crlf = source.indexOf('\r\n')
  const originalOffset = (offset: number) => {
    while (crlf >= 0 && crlf < offset + extra) {
      extra++
      crlf = source.indexOf('\r\n', crlf + 2)
    }
    return offset + extra
  }
  const parts = [original.slice(0, original.length - source.length)]
  const defaultEol = /\r\n?|\n/.exec(source)?.[0] ?? '\n'
  let position = 0
  for (const entry of replacements) {
    const start = originalOffset(entry.start)
    if (start < position)
      throw new Error('Edits must not overlap.')
    const eol = /\r\n?|\n/.exec(source.slice(start))?.[0] ?? defaultEol
    parts.push(source.slice(position, start), entry.text.replaceAll('\n', eol))
    position = originalOffset(entry.end)
  }
  parts.push(source.slice(position))
  const result = parts.join('')
  if (original === result)
    throw new Error('The edits would not change the file.')
  return result
}
