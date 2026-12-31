import { z } from 'zod'
import { SHELL_SANDBOX_BACKEND } from '../platform/identifiers'
import { shellProgramSchema } from '../shell/shellProgram'

const pathSchema = z.string().min(1).max(4_096).refine(path => /^(?:\/|[a-z]:\\)/i.test(path) && !path.includes('\0'))

export const sandboxEnvironmentStatusSchema = z.enum(['available', 'unavailable', 'unsupported', 'needs_setup', 'needs_repair', 'incompatible'])
export type SandboxEnvironmentStatus = z.infer<typeof sandboxEnvironmentStatusSchema>

const SANDBOX_AVAILABILITY = {
  available: { ready: true, isolated: true, action: null, checking: false },
  unavailable: { ready: false, isolated: true, action: null, checking: false },
  unsupported: { ready: false, isolated: false, action: null, checking: false },
  needs_setup: { ready: false, isolated: true, action: 'setup', checking: false },
  needs_repair: { ready: false, isolated: true, action: 'repair', checking: false },
  incompatible: { ready: false, isolated: true, action: null, checking: false },
  unknown: { ready: false, isolated: true, action: null, checking: false },
  checking: { ready: false, isolated: true, action: null, checking: true },
} as const

export function sandboxAvailability(status: SandboxEnvironmentStatus | 'unknown' | 'checking') {
  return { status, ...SANDBOX_AVAILABILITY[status] }
}

export const sandboxSetupResultSchema = z.enum(['ready', 'incompatible', 'cancelled', 'failed', 'busy'])
export type SandboxSetupResult = z.infer<typeof sandboxSetupResultSchema>

export const sandboxDirectoryRequestSchema = z.object({
  access: z.enum(['read', 'write']),
  path: z.string().trim().min(1).max(4_096),
  reason: z.string().trim().min(1).max(512),
}).strict()
export type SandboxDirectoryRequest = z.infer<typeof sandboxDirectoryRequestSchema>

export const sandboxDirectoryGrantSchema = z.object({
  access: z.enum(['read', 'write']),
  path: pathSchema,
  device: z.string().regex(/^\d{1,20}$/),
  inode: z.string().regex(/^\d{1,20}$/),
  birthtimeNs: z.string().regex(/^-?\d{1,24}$/).optional(),
}).strict()
export type SandboxDirectoryGrant = z.infer<typeof sandboxDirectoryGrantSchema>

export const sandboxCommandSchema = z.object({
  command: z.string().min(1).max(1024 * 1024),
  shell: shellProgramSchema.optional(),
  cwd: pathSchema,
  readOnly: z.boolean(),
  roots: z.array(pathSchema).min(1).max(128),
  rootIdentities: z.array(sandboxDirectoryGrantSchema).max(128).optional(),
  workspaceRoots: z.array(pathSchema).max(128).default([]),
  resourceReadRoots: z.array(pathSchema).max(512).default([]),
  additionalDirectories: z.array(sandboxDirectoryGrantSchema).max(128).default([]),
  requestId: z.uuid(),
  executionId: z.uuid().optional(),
  dispatchId: z.uuid().optional(),
  timeout: z.number().positive().max(86_400).optional(),
}).strict()

export type SandboxCommand = z.infer<typeof sandboxCommandSchema>

export const sandboxPreparationSchema = z.object({
  roots: z.array(pathSchema).max(128),
}).strict()

export const sandboxProcessInputSchema = sandboxCommandSchema.extend({
  home: pathSchema,
  privateRoot: pathSchema,
  receiptDirectory: pathSchema.optional(),
  protectedRoots: z.array(pathSchema).max(32),
  sensitiveRoots: z.array(pathSchema).max(128),
  searchDirectory: pathSchema,
  backend: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal(SHELL_SANDBOX_BACKEND.Linux), sandboxDirectory: pathSchema }).strict(),
    z.object({ kind: z.literal(SHELL_SANDBOX_BACKEND.MacOS) }).strict(),
    z.object({ kind: z.literal(SHELL_SANDBOX_BACKEND.Windows), executable: pathSchema, shell: pathSchema, systemRoot: pathSchema, protectionScope: pathSchema }).strict(),
  ]),
  path: z.string().max(32_768),
})
export type SandboxProcessInput = z.infer<typeof sandboxProcessInputSchema>
export type SandboxBackendInput<Kind extends SandboxProcessInput['backend']['kind']> = Omit<SandboxProcessInput, 'backend'> & {
  backend: Extract<SandboxProcessInput['backend'], { kind: Kind }>
}

export type SrtSandboxInput = SandboxBackendInput<typeof SHELL_SANDBOX_BACKEND.Linux | typeof SHELL_SANDBOX_BACKEND.MacOS>

export const sandboxNetworkTargetSchema = z.object({
  host: z.string().min(1).max(253).regex(/^[\w.:[\]-]+$/),
  port: z.number().int().min(1).max(65_535),
}).strict()
export type SandboxNetworkTarget = z.infer<typeof sandboxNetworkTargetSchema>

export const sandboxNetworkRequestSchema = sandboxNetworkTargetSchema.extend({
  requestId: z.uuid(),
})
export const sandboxCancelSchema = sandboxCommandSchema.pick({ requestId: true })
export const sandboxOutputSchema = sandboxCancelSchema.extend({ data: z.string().max(128 * 1024) })

export const sandboxRejectionCodeSchema = z.enum(['SANDBOX_UNAVAILABLE', 'SANDBOX_BUSY', 'SANDBOX_DIRECTORY_CHANGED'])
export type SandboxRejectionCode = z.infer<typeof sandboxRejectionCodeSchema>

export interface SandboxDispatchRejection {
  requestId: string
  code: SandboxRejectionCode
}

export const sandboxResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), exitCode: z.number().int().nullable() }).strict(),
  z.object({
    ok: z.literal(false),
    code: z.enum([...sandboxRejectionCodeSchema.options, 'SANDBOX_FAILED', 'SANDBOX_CANCELLED', 'SANDBOX_TIMEOUT']),
    notStarted: z.literal(true).optional(),
  }).strict(),
])
export type SandboxResult = z.infer<typeof sandboxResultSchema>

export const sandboxSettlementSchema = z.object({
  requestId: z.uuid(),
  processId: z.string().min(1).max(8192),
  settlement: z.enum(['pending', 'released', 'unknown']),
  executionId: z.uuid(),
  dispatchId: z.uuid(),
  launchState: z.enum(['prepared', 'authorized', 'settled']),
}).strict()

export const sandboxSettlementAckSchema = z.object({ accepted: z.literal(true) }).strict()

export const SANDBOX_RPC_TIMEOUT_MS = 25 * 60 * 60 * 1_000

export class ShellSandboxError extends Error {
  readonly code: Extract<SandboxResult, { ok: false }>['code']

  constructor(code: ShellSandboxError['code'], execution?: 'not-started' | 'unknown', options?: ErrorOptions) {
    const hints: Record<ShellSandboxError['code'], string> = {
      SANDBOX_UNAVAILABLE: 'The sandbox is unavailable. Check its status in the permission menu before retrying. Related commands remain blocked until the sandbox is available.',
      SANDBOX_FAILED: 'The sandboxed command could not complete. Do not assume it made no changes.',
      SANDBOX_CANCELLED: 'Command cancelled.',
      SANDBOX_TIMEOUT: 'Command timed out.',
      SANDBOX_BUSY: 'The sandbox is busy. Wait for running commands to finish.',
      SANDBOX_DIRECTORY_CHANGED: 'An authorized directory is unavailable or changed. Check its binding or ask the user to confirm the current directory before using it; do not retry with broader permissions.',
    }
    const fact = execution === 'not-started'
      ? 'The sandboxed command did not start. '
      : execution === 'unknown' ? 'The command outcome is unknown. Check the target state before continuing; do not replay a non-idempotent command. ' : ''
    super(`${code}: ${fact}${hints[code]}`, options)
    this.name = 'ShellSandboxError'
    this.code = code
  }
}
