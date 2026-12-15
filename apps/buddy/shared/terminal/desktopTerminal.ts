import { z } from 'zod'

const targetId = z.string().min(1).max(128).regex(/^[\w-]+$/u)
const sessionId = z.uuid()

export const terminalTargetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('conversation'), id: targetId }).strict(),
  z.object({ kind: z.literal('draft'), id: targetId, spaceId: targetId.nullable() }).strict(),
  z.object({ kind: z.literal('directory') }).strict(),
])
export const TERMINAL_INPUT_CHUNK = 32 * 1024
export const terminalRequestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('create'), target: terminalTargetSchema }).strict(),
  z.object({ action: z.literal('snapshot'), id: sessionId }).strict(),
  z.object({ action: z.literal('write'), id: sessionId, data: z.string().min(1).max(TERMINAL_INPUT_CHUNK) }).strict(),
  z.object({ action: z.literal('resize'), id: sessionId, cols: z.int().min(2).max(500), rows: z.int().min(1).max(250) }).strict(),
  z.object({ action: z.literal('close'), id: sessionId }).strict(),
])

export type TerminalTarget = z.infer<typeof terminalTargetSchema>
export type TerminalEvent
  = | { id: string, seq: number, type: 'data', data: string }
    | { id: string, seq: number, type: 'exit', code: number }

export interface TerminalSnapshot {
  seq: number
  cols: number
  rows: number
  data: string
  exitCode: number | null
}

export const terminalLaunchFailureSchema = z.enum(['directory', 'limit', 'timeout', 'wslIdentity', 'wslDirectory', 'wslRuntime', 'wslShell', 'sshDisabled', 'sshIdentity', 'sshRuntime', 'failed'])
export type TerminalLaunchFailure = z.infer<typeof terminalLaunchFailureSchema>

export interface DesktopTerminalApi {
  create: (target: TerminalTarget) => Promise<{ id: string, cwd: string } | { error: TerminalLaunchFailure } | null>
  snapshot: (id: string) => Promise<TerminalSnapshot | null>
  write: (id: string, data: string) => Promise<void>
  resize: (id: string, cols: number, rows: number) => Promise<void>
  close: (id: string) => Promise<void>
  onEvent: (listener: (event: TerminalEvent) => void) => () => void
}

export const TERMINAL_CHANNEL = 'lexora:desktop-terminal'
export const TERMINAL_EVENT = 'lexora:desktop-terminal:event'
