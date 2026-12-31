import { z } from 'zod'
import { desktopOpenResultSchema } from '../../shared/service/localServiceProtocol'

// These fields travel only on the local management / inherited launcher channels.
// Do not add diagnostics to the product desktop.open receipt.
export const startupFailureSchema = z.object({
  code: z.string().regex(/^[A-Z][A-Z0-9_]{0,95}$/),
  sqliteCode: z.number().int().positive().max(0x7FFFFFFF).optional(),
}).strict()
export type StartupFailure = z.infer<typeof startupFailureSchema>

export function startupFailure(error: unknown, fallback = 'SERVICE_START_FAILED'): StartupFailure {
  if (!(error instanceof Error))
    return { code: fallback }
  const code = 'code' in error ? error.code : error.message
  if (code === 'ERR_SQLITE_ERROR') {
    const sqliteCode = 'errcode' in error ? error.errcode : undefined
    return startupFailureSchema.safeParse({ code, sqliteCode }).data ?? { code }
  }
  if (typeof code === 'string' && /^(?:(?:SERVICE|STORAGE|PLATFORM_HOST|PRIVATE_DIRECTORIES|DESKTOP_OPEN)_[A-Z0-9_]{1,72}|EACCES|EPERM|ENOENT|ENOTDIR|EROFS|ENOSPC|EIO|POWERSHELL_UNAVAILABLE|NETWORK_START_FAILED)$/.test(code))
    return { code }
  return { code: fallback }
}

export const restartRecoverySchema = z.object({
  failure: startupFailureSchema,
  retry: z.boolean(),
  buildId: z.string().regex(/^[a-f0-9]{64}$/),
  parentOperationId: z.uuid(),
  hostLaunchId: z.uuid().optional(),
  serviceInstanceId: z.uuid().optional(),
}).strict()
export const RESTART_RECOVERY_ARGUMENT = '--lexora-restart-recovery'
export const RESTART_RETRY_EXIT = 42

export const launcherIntentSchema = z.object({ kind: z.literal('tasks'), foregroundLaunch: z.literal(true) }).strict()
const launcherOpenResultSchema = desktopOpenResultSchema.extend({
  reason: z.enum(['locked', 'cancelled', 'startup_failed', 'ui_not_ready']).optional(),
  failure: startupFailureSchema.optional(),
  hostLaunchId: z.uuid().optional(),
}).strict()

export type LauncherOpenResult = z.infer<typeof launcherOpenResultSchema>

export function readLauncherOpenResult(raw: unknown) {
  const reply = launcherOpenResultSchema.safeParse(raw).data
  return { outcome: reply ? launcherOpenOutcome(reply) : 'invalid_reply', reply } as const
}

export function needsLauncherRecovery(outcome: string) {
  return outcome !== 'visible' && outcome !== 'locked' && outcome !== 'cancelled' && outcome !== 'refused'
}

function launcherOpenOutcome(reply: LauncherOpenResult) {
  const { accepted, uiReady, targetVisible, visible, focused, reason, failure } = reply
  if ((reason === 'startup_failed') !== !!failure)
    return 'invalid_reply'
  if (!accepted)
    return uiReady || targetVisible || visible || focused ? 'invalid_reply' : reason ?? 'refused'
  if (reason)
    return 'invalid_reply'
  if (!visible)
    return 'hidden'
  if (!uiReady)
    return 'ui_not_ready'
  return targetVisible ? 'visible' : 'target_not_visible'
}
