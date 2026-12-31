import { z } from 'zod'
import { extensionIdSchema } from './extensionManifest.ts'
import { extensionPathSchema } from './extensionPath.ts'

export const mcpDesktopVariables = ['DISPLAY', 'XAUTHORITY', 'XDG_SESSION_TYPE', 'XDG_CURRENT_DESKTOP', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'WAYLAND_DISPLAY', 'LANG'] as const

export const extensionMcpLaunchRpc = {
  method: 'extensions.capabilities.prepareMcpLaunch',
  input: z.object({
    extensionId: extensionIdSchema,
    revision: z.string().regex(/^[a-f0-9]{64}$/),
    contributionId: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
    command: extensionPathSchema,
  }).strict(),
  response: z.object({
    hash: z.string().regex(/^[a-f0-9]{64}$/),
    environment: z.partialRecord(
      z.enum([...mcpDesktopVariables, 'LEXORA_VIEW_HOST_PID']),
      z.string().max(8192).refine(value => !value.includes('\0') && !value.startsWith('()')),
    ).refine(({ LEXORA_VIEW_HOST_PID: pid }) => pid === undefined || (/^[1-9]\d{0,9}$/.test(pid) && Number(pid) <= 0xFFFF_FFFF)),
  }).strict(),
} as const

export type ExtensionMcpLaunchInput = z.infer<typeof extensionMcpLaunchRpc.input>
export type ExtensionMcpLaunch = z.infer<typeof extensionMcpLaunchRpc.response>
export type PrepareMcpLaunch = (input: ExtensionMcpLaunchInput, signal: AbortSignal) => Promise<ExtensionMcpLaunch>
