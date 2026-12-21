import { z } from 'zod'
import { TERMINAL_INPUT_CHUNK } from './desktopTerminal'

export const terminalAgentRpc = 'host.terminal.session'
export const terminalKeys = {
  'enter': '\r',
  'tab': '\t',
  'escape': '\x1B',
  'backspace': '\x7F',
  'up': '\x1B[A',
  'down': '\x1B[B',
  'right': '\x1B[C',
  'left': '\x1B[D',
  'ctrl+c': '\x03',
  'ctrl+d': '\x04',
  'ctrl+l': '\x0C',
} as const

const id = z.string().min(1).max(128)
const owner = z.object({
  conversationId: id,
  branchId: id,
  buddyId: id,
  runId: id,
  generation: z.int().nonnegative(),
  workspaceKey: z.string().nullable(),
  userSessions: z.boolean(),
}).strict()
const sessionId = z.uuid()
const waitMs = z.int().min(0).max(30_000).optional()
export const terminalCommandSchema = z.discriminatedUnion('action', [
  z.object({ action: z.enum(['list', 'finish']) }).strict(),
  z.object({ action: z.enum(['claim', 'release', 'show', 'close']), sessionId }).strict(),
  z.object({ action: z.literal('open'), waitMs }).strict(),
  z.object({ action: z.literal('read'), sessionId, afterSeq: z.int().nonnegative().optional(), lines: z.int().min(1).max(300).optional(), waitMs }).strict(),
  z.object({ action: z.literal('write'), sessionId, data: z.string().max(TERMINAL_INPUT_CHUNK - 1), submit: z.boolean().optional(), waitMs }).strict(),
  z.object({ action: z.enum(['enter', 'interrupt']), sessionId, waitMs }).strict(),
  z.object({ action: z.literal('send_keys'), sessionId, key: z.enum(Object.keys(terminalKeys) as (keyof typeof terminalKeys)[]), waitMs }).strict(),
])

export const terminalAgentRequestSchema = z.object({ owner, command: terminalCommandSchema }).strict()
const summary = z.object({
  sessionId,
  kind: z.enum(['local', 'wsl', 'ssh']),
  cwd: z.string(),
  canControl: z.boolean(),
  canClaim: z.boolean(),
  userOwned: z.boolean(),
  exitCode: z.int().nullable(),
}).strict()
export const terminalAgentResultSchema = z.union([
  z.object({ sessions: z.array(summary).max(16) }).strict(),
  summary.extend({
    seq: z.int().nonnegative(),
    text: z.string().max(24_000),
    truncated: z.boolean(),
    reset: z.boolean(),
    screen: z.enum(['normal', 'alternate']),
    input: z.string().max(2048).nullable(),
    lastCommand: z.string().max(2048).nullable(),
    sent: z.boolean().optional(),
  }),
  z.object({ sessionId, status: z.enum(['released', 'closed', 'shown']) }).strict(),
  z.object({ status: z.literal('finished') }).strict(),
  z.object({ error: z.string().max(128), sent: z.boolean().optional() }).strict(),
])

export type TerminalAgentRequest = z.infer<typeof terminalAgentRequestSchema>
export type TerminalAgentResult = z.infer<typeof terminalAgentResultSchema>
export type TerminalAgentHost = (request: TerminalAgentRequest, signal?: AbortSignal) => Promise<TerminalAgentResult>
