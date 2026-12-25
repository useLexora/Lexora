// Model-facing declarations and prompt text are compatible with
// @earendil-works/pi-coding-agent 1.10.0. See native/pi-coding-agent/LICENSE.pi.
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { createBashToolDefinition, createPowerShellToolDefinition } from '../../sandbox/shellTool'
import { editTool, writeTool } from './fileMutationExtension'

const list = Type.Object({
  path: Type.Optional(Type.String({ description: 'Directory to list (default: current directory)' })),
  limit: Type.Optional(Type.Number({ description: 'Maximum number of entries to return (default: 500)' })),
})
const find = Type.Object({
  pattern: Type.String({ description: 'Glob pattern relative to the search directory, e.g. \'src/**/*.ts\'. Without \'/\', e.g. \'*.ts\', it matches file names at any depth' }),
  path: Type.Optional(Type.String({ description: 'Directory to search in (default: current directory)' })),
  limit: Type.Optional(Type.Number({ description: 'Maximum number of results (default: 1000)' })),
})
const grep = Type.Object({
  pattern: Type.String({ description: 'Search pattern (regex or literal string)' }),
  path: Type.Optional(Type.String({ description: 'Directory or file to search (default: current directory)' })),
  glob: Type.Optional(Type.String({ description: 'Filter files by glob pattern relative to path, e.g. \'src/**/*.ts\'. Without \'/\', e.g. \'*.ts\', it matches file names at any depth' })),
  ignoreCase: Type.Optional(Type.Boolean({ description: 'Case-insensitive search (default: false)' })),
  literal: Type.Optional(Type.Boolean({ description: 'Treat pattern as literal string instead of regex (default: false)' })),
  context: Type.Optional(Type.Number({ description: 'Number of lines to show before and after each match (default: 0)' })),
  limit: Type.Optional(Type.Number({ description: 'Maximum number of matches to return (default: 100)' })),
})

// Preserve the public Pi 1.10.0 model declarations for existing conversations.
// Implementations use only Buddy-owned capabilities and approved search binaries.
export function createBuiltinTools(cwd: string): ToolDefinition<any, any>[] {
  const lsTool: ToolDefinition<typeof list> = {
    name: 'ls',
    label: 'ls',
    description: 'List directory contents. Returns entries sorted alphabetically, with \'/\' suffix for directories. Includes dotfiles. Output is truncated to 500 entries or 50KB (whichever is hit first).',
    promptSnippet: 'List directory contents',
    parameters: list,
    async execute(_id, args, signal, _update, ctx) {
      return (await import('../files/searchFiles')).listFiles(ctx?.cwd || cwd, args, signal)
    },
  }
  const findTool: ToolDefinition<typeof find> = {
    name: 'find',
    label: 'find',
    description: 'Search for files by glob pattern. Returns matching file paths relative to the search directory. Respects .gitignore. Output is truncated to 1000 results or 50KB (whichever is hit first).',
    promptSnippet: 'Find files by glob pattern (respects .gitignore)',
    parameters: find,
    async execute(_id, args, signal, _update, ctx) {
      return (await import('../files/searchFiles')).findFiles(ctx?.cwd || cwd, args, signal)
    },
  }
  const grepTool: ToolDefinition<typeof grep> = {
    name: 'grep',
    label: 'grep',
    description: 'Search file contents for a pattern. Returns matching lines with file paths and line numbers. Respects .gitignore. Output is truncated to 100 matches or 50KB (whichever is hit first). Long lines are truncated to 500 chars.',
    promptSnippet: 'Search file contents for patterns (respects .gitignore)',
    parameters: grep,
    async execute(_id, args, signal, _update, ctx) {
      return (await import('../files/searchFiles')).grepFiles(ctx?.cwd || cwd, args, signal)
    },
  }
  return [createBashToolDefinition(cwd), createPowerShellToolDefinition(cwd), editTool, writeTool, grepTool, findTool, lsTool]
}
