import type { RuntimeRequestContract } from '../runtime/apiContract'
import { z } from 'zod'
import { releaseVersionSchema } from '../releases/version'
import { workspaceRuntimeTargets } from '../releases/workspaceRuntime'
import { spaceFileTargetSchema } from './spaceFileApi'

const target = z.enum(workspaceRuntimeTargets)
const feature = z.enum(['search', 'repository']).optional()
export const workspaceRuntimeAccess = {
  method: 'desktopWorkspace.runtimeAccess',
  input: spaceFileTargetSchema.omit({ path: true }).extend({ install: target.optional(), feature }).strict(),
  response: z.discriminatedUnion('status', [
    z.object({
      status: z.literal('ready'),
      optionalUpdate: z.object({ version: releaseVersionSchema, recommended: releaseVersionSchema, target }).strict().optional(),
    }).strict(),
    z.object({ status: z.literal('install'), target, cached: z.literal(true).optional() }).strict(),
    z.object({ status: z.literal('update'), target, feature }).strict(),
    z.object({ status: z.literal('repair'), target }).strict(),
    z.object({
      status: z.literal('failed'),
      reason: z.enum(['directory', 'connection', 'disabled', 'identity', 'storage', 'execution', 'download', 'release', 'hostStorage', 'verification', 'unsupported', 'runtime', 'busy']),
      target: target.optional(),
    }).strict(),
  ]),
} as const satisfies RuntimeRequestContract

export type RuntimeAccessRequest = z.infer<typeof workspaceRuntimeAccess.input>
export type RuntimeAccessResult = z.infer<typeof workspaceRuntimeAccess.response>
