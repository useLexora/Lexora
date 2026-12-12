import type { WslSessionWorkspace } from '../../spaces/WslSessionWorkspace'
import type { BuddyInProcessExtension } from './BuddyInProcessExtension'
import { Type } from 'typebox'

export const WSL_FILE_EXTENSION = 'lexora-wsl-files'
export const WSL_FILE_TOOLS: readonly string[] = ['ls', 'read']
export const WSL_SESSION_TOOLS = [...WSL_FILE_TOOLS, 'lexora_tool_search', 'lexora_ask_user', 'lexora_wait_user']

export function createWslFileExtension(workspace: Pick<WslSessionWorkspace, 'list' | 'text'>): BuddyInProcessExtension {
  return {
    name: WSL_FILE_EXTENSION,
    factory(pi) {
      pi.registerTool({
        name: 'ls',
        label: 'List WSL directory',
        description: 'List the selected Linux workspace directory. Paths use Linux syntax. Pass nextCursor as cursor to continue.',
        parameters: Type.Object({ path: Type.Optional(Type.String()), cursor: Type.Optional(Type.String({ maxLength: 512 })) }),
        async execute(_id, input, signal) {
          signal?.throwIfAborted()
          const page = await workspace.list(input.path || '.', input.cursor)
          signal?.throwIfAborted()
          const text = JSON.stringify({ entries: page.entries.map(({ name, kind, unavailable }) => ({ name, kind, unavailable })), nextCursor: page.nextCursor })
          return { content: [{ type: 'text', text }], details: {} }
        },
      })
      pi.registerTool({
        name: 'read',
        label: 'Read WSL file',
        description: 'Read lines from a UTF-8 text file in the selected Linux workspace. Lines start at 1.',
        parameters: Type.Object({ path: Type.String(), offset: Type.Optional(Type.Integer({ minimum: 1 })), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 2000 })) }),
        async execute(_id, input, signal) {
          signal?.throwIfAborted()
          const lines = (await workspace.text(input.path)).split('\n')
          const start = (input.offset ?? 1) - 1
          const selected = lines.slice(start, start + Math.min(input.limit ?? 200, 2000)).join('\n')
          signal?.throwIfAborted()
          return { content: [{ type: 'text', text: selected.slice(0, 64 * 1024) }], details: { totalLines: lines.length, truncated: selected.length > 64 * 1024 || start + (input.limit ?? 200) < lines.length } }
        },
      })
    },
  }
}
