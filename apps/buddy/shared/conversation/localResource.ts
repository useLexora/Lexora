import { z } from 'zod'
import { isAbsolutePath } from '../runtime/apiValidation'
import { spaceFileTargetSchema } from '../spaces/spaceFileApi'

export const localResourcePathSchema = z.string().min(1).max(4096).refine(value => isAbsolutePath(value) && !value.includes('\0'))

const resourceSchema = z.object({
  kind: z.enum(['file', 'directory']),
  mimeType: z.string().max(255),
  name: z.string().min(1).max(255),
  path: localResourcePathSchema,
  sizeBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
}).strict()

export const desktopVersionSchema = z.string().regex(/^[a-f0-9]{64}$/)
export const buddyLocalResourceSchema = resourceSchema.readonly()
export const buddyWorkspaceResourceSchema = resourceSchema.extend({
  path: localResourcePathSchema.refine(path => path.startsWith('/') && !path.includes('\\')),
  target: spaceFileTargetSchema.readonly(),
}).readonly()

export type BuddyWorkspaceResource = z.infer<typeof buddyWorkspaceResourceSchema>

export type BuddyLocalResource = z.infer<typeof buddyLocalResourceSchema>
