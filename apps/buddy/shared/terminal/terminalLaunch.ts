import type { RuntimeRequestContract } from '../runtime/apiContract'
import { z } from 'zod'
import { sshWorkspaceSchema, workspaceRuntimeReleaseSchema, wslWorkspaceSchema } from '../spaces/linuxWorkspace'
import { taskTerminalTargetSchema } from './desktopTerminal'

const linuxLaunch = {
  cwd: z.string().startsWith('/').max(4096).refine(path => !path.includes('\0')),
  release: workspaceRuntimeReleaseSchema,
}

const terminalLaunchSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('local'), cwd: z.string().min(1) }).strict(),
  z.object({ kind: z.literal('wsl'), workspace: wslWorkspaceSchema, ...linuxLaunch }).strict(),
  z.object({ kind: z.literal('ssh'), workspace: sshWorkspaceSchema, ...linuxLaunch }).strict(),
])

export type TerminalLaunchTarget = z.infer<typeof terminalLaunchSchema>

export const terminalLaunchRpc = {
  method: 'desktopTerminal.resolveLaunch',
  input: taskTerminalTargetSchema,
  response: terminalLaunchSchema.nullable(),
} as const satisfies RuntimeRequestContract
