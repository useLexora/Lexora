import type { BashOperations, BashToolDetails, ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'

const parameters = Type.Object({
  command: Type.String({ description: 'Shell command to execute' }),
  timeout: Type.Optional(Type.Number({ description: 'Timeout in seconds (optional, no default timeout)' })),
})
const outputSchema = Type.Object({
  output: Type.String({ description: 'Combined stdout and stderr, possibly truncated' }),
  truncated: Type.Boolean(),
  full_output_path: Type.Optional(Type.String({ description: 'Full output, when truncated' })),
  full_output_error: Type.Optional(Type.String({ description: 'Why the full output could not be saved, when truncated and saving failed' })),
  exit_code: Type.Number(),
  wall_time_seconds: Type.Number(),
})

interface Options {
  exposeSessionEnvironment: false
  operations?: BashOperations
}

function shell(cwd: string, name: 'bash' | 'powershell', options?: Options): ToolDefinition<typeof parameters, BashToolDetails | undefined> {
  const display = name === 'bash' ? 'bash' : 'PowerShell'
  return {
    name,
    label: name,
    description: `Execute a ${display} command in the current working directory. Returns stdout and stderr. Output is truncated to last 2000 lines or 50KB (whichever is hit first). If truncated, full output is saved to a temp file. Optionally provide a timeout in seconds.`,
    promptSnippet: name === 'bash' ? 'Execute bash commands (ls, grep, find, etc.)' : 'Execute PowerShell commands',
    promptGuidelines: ['You can inspect PI_* environment variables for current model and session details.'],
    parameters,
    outputSchema,
    constrainedSampling: { type: 'json_schema', strict: 'prefer' },
    async execute(_id, input, signal, update, ctx) {
      if (!options)
        throw new Error('SHELL_INVOCATION_REQUIRED')
      return (await import('./executeShellTool')).executeShellTool(ctx?.cwd || cwd, input, options.operations, signal, update)
    },
  }
}

export function createBashToolDefinition(cwd: string, options?: Options) {
  return shell(cwd, 'bash', options)
}

export function createPowerShellToolDefinition(cwd: string, options?: Options) {
  return shell(cwd, 'powershell', options)
}
