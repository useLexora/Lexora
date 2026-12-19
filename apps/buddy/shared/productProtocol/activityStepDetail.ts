import { z } from 'zod'
import { imageToolPresentationSchema } from '../runs/runEventPresentation'
import { productIdSchema } from './scalars'
import { productActivityStepSchema } from './turns'

export const productActivityImageSchema = imageToolPresentationSchema.pick({
  card: true,
  artifactIds: true,
  generatedCount: true,
  status: true,
  reference: true,
  prompt: true,
  description: true,
})

const revision = z.string().regex(/^[0-9a-f]{64}$/)
export const STEP_DETAIL_TEXT_LIMIT = 12 * 1024
export const productActivityStepTargetSchema = z.object({
  conversationId: productIdSchema,
  branchId: productIdSchema,
  runId: productIdSchema,
  groupId: productIdSchema,
  stepId: productIdSchema,
}).strict()
export const productReadActivityStepDetailInputSchema = productActivityStepTargetSchema.extend({
  knownRevision: revision.optional(),
}).strict()
export const productReadActivityStepDetailResultSchema = z.object({
  stepId: productIdSchema,
  status: productActivityStepSchema.shape.status,
  messageId: productIdSchema.nullable(),
  revision,
  available: z.boolean(),
  truncated: z.boolean(),
  text: z.string().max(STEP_DETAIL_TEXT_LIMIT).nullable(),
}).strict()
export type ProductReadActivityStepDetailInput = z.infer<typeof productReadActivityStepDetailInputSchema>
