import { lstat, readdir, unlink } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import process from 'node:process'
import { z } from 'zod'
import { readPrivateServiceJson, writePrivateServiceJson } from './serviceFiles'
import { startupFailureSchema } from './serviceStartupFailure'

const corePrefix = 'core-host-startup-'
function coreFile(id: string) {
  return `${corePrefix}${z.uuid().parse(id)}.json`
}

async function coreFiles(directory: string) {
  return (await readdir(directory)).filter(name => name.startsWith(corePrefix) && name.endsWith('.json') && z.uuid().safeParse(name.slice(corePrefix.length, -5)).success)
}

// Only remove the snapshot of prior records observed while we still own the
// profile. A late writer may finish after release, but never at our pathname.
export function pruneCoreStartupRecords(directory: string, serviceInstanceId: string, stopping: AbortSignal) {
  void coreFiles(directory).then(async (files) => {
    for (const name of files) {
      if (stopping.aborted)
        return
      if (name !== coreFile(serviceInstanceId))
        await unlink(join(directory, name)).catch(() => {})
    }
  }).catch(() => {})
}

const stageSchema = z.enum(['installation', 'connect', 'storage', 'service_start', 'open_desktop', 'core_management', 'host_spawn', 'host_bootstrap', 'host_handshake', 'runtime'])
const outcomeSchema = z.enum(['pending', 'ready', 'maintenance', 'failed', 'cancelled', 'timeout', 'channel_closed', 'remote_error', 'request_failed', 'invalid_reply', 'startup_failed', 'locked', 'refused', 'hidden', 'ui_not_ready', 'target_not_visible', 'visible'])
const pid = z.number().int().positive().max(0xFFFFFFFF)
const errorCode = z.string().regex(/^[A-Z][A-Z0-9_]{0,95}$/)
const failureSchema = startupFailureSchema.extend({ cause: errorCode.optional() })
const correlationSchema = z.object({
  serviceInstanceId: z.uuid().optional(),
  parentOperationId: z.uuid().optional(),
  hostLaunchId: z.uuid().optional(),
  cleanup: z.object({
    outcome: z.enum(['verified', 'failed', 'pending']),
    component: z.string().regex(/^[a-z_]{1,32}$/).optional(),
    durationMs: z.number().int().nonnegative().optional(),
    hostVerifiedBy: z.enum(['process_group', 'exit_and_guard']).optional(),
    code: errorCode.optional(),
  }).strict().optional(),
}).strict()
// Export only structured facts, never the private record, paths or process IDs.
export const startupDiagnosticSchema = z.object({
  stage: stageSchema,
  outcome: outcomeSchema,
  failure: failureSchema,
  parentOperationId: z.uuid(),
  hostLaunchId: z.uuid().optional(),
  core: z.object({
    startedAt: z.iso.datetime(),
    occurredAt: z.iso.datetime(),
    stage: stageSchema,
    outcome: outcomeSchema,
    parentOperationId: z.uuid().optional(),
    failure: failureSchema.optional(),
    cleanup: correlationSchema.shape.cleanup,
  }).optional(),
})
export type StartupDiagnostic = z.infer<typeof startupDiagnosticSchema>

const recordSchema = correlationSchema.extend({
  version: z.literal(1),
  buildId: z.string().regex(/^[a-f0-9]{64}$/),
  startedAt: z.iso.datetime(),
  occurredAt: z.iso.datetime(),
  pid,
  corePid: pid.optional(),
  hostPid: pid.optional(),
  stage: stageSchema,
  outcome: outcomeSchema,
  failure: failureSchema.optional(),
}).strict()

export async function readCoreStartupRecord(root: string, buildId: string, match: { serviceInstanceId?: string, parentOperationId?: string, hostLaunchId?: string }) {
  if (!match.serviceInstanceId && !match.parentOperationId)
    return
  try {
    const directory = join(root, '.runtime')
    // A launcher can miss discovery completely if the service failed early.
    const names = match.serviceInstanceId ? [coreFile(match.serviceInstanceId)] : await coreFiles(directory)
    for (const name of names) {
      const parsed = recordSchema.safeParse(await readPrivateServiceJson(join(directory, name)).catch(() => undefined)).data
      if (!parsed || parsed.buildId !== buildId || (match.serviceInstanceId ? parsed.serviceInstanceId !== match.serviceInstanceId : parsed.parentOperationId !== match.parentOperationId))
        continue
      if (!match.hostLaunchId || match.hostLaunchId === parsed.hostLaunchId)
        return parsed
    }
  }
  catch { return undefined }
}

export function createPrivateStartupRecord(directory: string, source: 'launcher' | 'core', buildId: string) {
  const startedAt = new Date().toISOString()
  let pending = Promise.resolve()
  let latest = 0
  return (stage: z.infer<typeof stageSchema>, outcome: z.infer<typeof outcomeSchema>, processes: { corePid?: number, hostPid?: number } & z.infer<typeof correlationSchema> = {}, failure?: z.infer<typeof failureSchema>) => {
    const occurredAt = new Date().toISOString()
    const revision = ++latest
    pending = pending.then(async () => {
      if (revision !== latest || !isAbsolute(directory))
        return
      const record = recordSchema.parse({ version: 1, buildId, startedAt, occurredAt, pid: process.pid, ...processes, stage, outcome, ...(failure ? { failure } : {}) })
      const stat = await lstat(directory)
      if (!stat.isDirectory() || (process.platform !== 'win32' && (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)))
        return
      const name = source === 'launcher' ? 'foreground-launch.json' : coreFile(record.serviceInstanceId!)
      await writePrivateServiceJson(join(directory, name), record)
    }).catch(() => {})
    return pending
  }
}
