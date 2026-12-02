import { z } from 'zod'

export const DEFAULT_MODEL_RETRY_LIMIT = 3
export const DEFAULT_CODEMODE_WORKER_LIMIT = 8
export const DEFAULT_CODEMODE_MODEL_CONCURRENCY = 4
export const MAX_CODEMODE_MODEL_CONCURRENCY = 16

export const modelRetryLimitSchema = z.union([z.number().int().nonnegative(), z.literal('unlimited')])
export type ModelRetryLimit = z.infer<typeof modelRetryLimitSchema>
export const codemodeWorkerLimitSchema = z.union([z.number().int().positive(), z.literal('unlimited')])
export type CodemodeWorkerLimit = z.infer<typeof codemodeWorkerLimitSchema>
export const codemodeModelConcurrencySchema = z.number().int().min(1).max(MAX_CODEMODE_MODEL_CONCURRENCY)
export type CodemodeModelConcurrency = z.infer<typeof codemodeModelConcurrencySchema>
export const codemodeOverflowSchema = z.enum(['wait', 'reject'])
export const codemodeModeSchema = z.enum(['off', 'on', 'only'])
export type CodemodeMode = z.infer<typeof codemodeModeSchema>
export const codemodeClassifierModelSchema = z.object({
  providerId: z.string().min(1),
  modelId: z.string().min(1),
}).strict().nullable()
export type CodemodeClassifierModel = z.infer<typeof codemodeClassifierModelSchema>
export const codemodeTextModelSchema = z.object({
  providerId: z.string().min(1),
  modelId: z.string().min(1),
}).strict().nullable()
export type CodemodeTextModel = z.infer<typeof codemodeTextModelSchema>

export const runtimePreferencesSchema = z.object({
  cacheWarming: z.enum(['off', 'streaming']),
  codemode: codemodeModeSchema,
  codemodeWorkerLimit: codemodeWorkerLimitSchema,
  codemodeOverflow: codemodeOverflowSchema,
  codemodeClassifierModel: codemodeClassifierModelSchema,
  codemodeTextModel: codemodeTextModelSchema,
  codemodeModelConcurrency: codemodeModelConcurrencySchema,
  modelRetryLimit: modelRetryLimitSchema,
}).strict()

export type RuntimePreferences = z.infer<typeof runtimePreferencesSchema>

export const DEFAULT_RUNTIME_PREFERENCES: RuntimePreferences = {
  cacheWarming: 'off',
  codemode: 'on',
  codemodeWorkerLimit: DEFAULT_CODEMODE_WORKER_LIMIT,
  codemodeOverflow: 'wait',
  codemodeClassifierModel: null,
  codemodeTextModel: null,
  codemodeModelConcurrency: DEFAULT_CODEMODE_MODEL_CONCURRENCY,
  modelRetryLimit: DEFAULT_MODEL_RETRY_LIMIT,
}

export const runtimePreferencesRpc = {
  get: 'host.runtimePreferences.get',
  getDefaultPermissionMode: 'host.runtimePreferences.getDefaultPermissionMode',
  getFollowUpBehavior: 'host.runtimePreferences.getFollowUpBehavior',
  changed: 'runtime.preferences.changed',
} as const
