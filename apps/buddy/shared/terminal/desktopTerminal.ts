import { z } from 'zod'
import { sshAliasSchema, sshHostBindingSchema } from '../spaces/linuxWorkspace'

const targetId = z.string().min(1).max(128).regex(/^[\w-]+$/u)
const sessionId = z.uuid()

export const taskTerminalTargetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('conversation'), id: targetId }).strict(),
  z.object({ kind: z.literal('draft'), id: targetId, spaceId: targetId.nullable() }).strict(),
  z.object({ kind: z.literal('directory') }).strict(),
])
export const deviceTerminalTargetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('local') }).strict(),
  z.object({ kind: z.literal('ssh'), alias: sshAliasSchema, binding: sshHostBindingSchema }).strict(),
  z.object({ kind: z.literal('wsl'), distributionId: z.uuid() }).strict(),
])
export const terminalTargetSchema = z.discriminatedUnion('kind', [
  ...taskTerminalTargetSchema.options,
  ...deviceTerminalTargetSchema.options,
])
export const TERMINAL_INPUT_CHUNK = 32 * 1024
export const terminalRequestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('create'), target: terminalTargetSchema }).strict(),
  z.object({ action: z.literal('snapshot'), id: sessionId }).strict(),
  z.object({ action: z.literal('write'), id: sessionId, data: z.string().min(1).max(TERMINAL_INPUT_CHUNK) }).strict(),
  z.object({ action: z.literal('resize'), id: sessionId, cols: z.int().min(2).max(500), rows: z.int().min(1).max(250) }).strict(),
  z.object({ action: z.literal('close'), id: sessionId }).strict(),
])

export type TaskTerminalTarget = z.infer<typeof taskTerminalTargetSchema>
export type DeviceTerminalTarget = z.infer<typeof deviceTerminalTargetSchema>
export type TerminalTarget = z.infer<typeof terminalTargetSchema>
export type TerminalEvent
  = | { id: string, seq: number, type: 'data', data: string }
    | { id: string, seq: number, type: 'exit', code: number }

export interface TerminalPresentation {
  action: 'show' | 'close'
  conversationId: string
  id: string
  cwd: string
}

export interface TerminalSnapshot {
  seq: number
  cols: number
  rows: number
  data: string
  exitCode: number | null
}

export const terminalLaunchFailureSchema = z.enum(['directory', 'limit', 'timeout', 'wslIdentity', 'wslDirectory', 'wslRuntime', 'wslShell', 'sshDisabled', 'sshIdentity', 'sshPasswordRequired', 'sshRuntime', 'failed'])
export type TerminalLaunchFailure = z.infer<typeof terminalLaunchFailureSchema>

export interface DesktopTerminalApi {
  create: (target: TerminalTarget) => Promise<{ id: string, cwd: string } | { error: TerminalLaunchFailure } | null>
  snapshot: (id: string) => Promise<TerminalSnapshot | null>
  write: (id: string, data: string) => Promise<void>
  resize: (id: string, cols: number, rows: number) => Promise<void>
  close: (id: string) => Promise<void>
  onEvent: (listener: (event: TerminalEvent) => void) => () => void
  onPresentation?: (listener: (event: TerminalPresentation) => void) => () => void
}

export const TERMINAL_CHANNEL = 'lexora:desktop-terminal'
export const TERMINAL_EVENT = 'lexora:desktop-terminal:event'
export const TERMINAL_PRESENT = 'lexora:desktop-terminal:present'

export function isTerminalReply(data: string): boolean {
  // The host answers cursor reports; CSI 1;...R from the viewport is modified F3.
  if (data.startsWith('\x1B['))
    return /^(?:[IO]|\?1;2c|>0;276;0c|\??\d+;[0-4]\$y|[468];\d+;\d+t)$/u.test(data.slice(2))
  if (!data.endsWith('\x1B\\'))
    return false
  if (data.startsWith('\x1B]'))
    return /^(?:1[012]|4;\d{1,3});rgb:[\da-f]{4}\/[\da-f]{4}\/[\da-f]{4}$/u.test(data.slice(2, -2))
  return data.startsWith('\x1BP') && /^(?:0\$r|1\$r(?:0m|\d+;\d+r|[01]"q|61;1"p|[1-6] q))$/u.test(data.slice(2, -2))
}
