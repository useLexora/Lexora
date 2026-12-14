import type { RuntimeRequestContract } from '../runtime/apiContract'
import { z } from 'zod'
import { workspaceRuntimeReleaseSchema, wslWorkspaceSchema } from '../spaces/wslWorkspace'
import { terminalTargetSchema } from './desktopTerminal'

const terminalLaunchSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('local'), cwd: z.string().min(1) }).strict(),
  z.object({
    kind: z.literal('wsl'),
    workspace: wslWorkspaceSchema,
    cwd: z.string().startsWith('/').max(4096),
    release: workspaceRuntimeReleaseSchema,
  }).strict(),
])

export type TerminalLaunchTarget = z.infer<typeof terminalLaunchSchema>

export const terminalLaunchRpc = {
  method: 'desktopTerminal.resolveLaunch',
  input: terminalTargetSchema,
  response: terminalLaunchSchema.nullable(),
} as const satisfies RuntimeRequestContract
