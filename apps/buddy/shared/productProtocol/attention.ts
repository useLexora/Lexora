import { z } from 'zod'
import { productIdSchema } from './scalars'

const attentionId = z.string().min(1).max(265)
const identity = {
  id: attentionId,
  conversationId: productIdSchema,
  branchId: productIdSchema,
  title: z.string().max(240).nullable(),
  occurredAt: z.iso.datetime(),
}
export const productAttentionSchema = z.discriminatedUnion('kind', [
  z.object({ ...identity, kind: z.literal('approval'), approvalId: productIdSchema, expiresAt: z.iso.datetime() }).strict(),
  z.object({ ...identity, kind: z.literal('question'), requestId: productIdSchema }).strict(),
  z.object({ ...identity, kind: z.literal('result'), resultRunId: productIdSchema, status: z.enum(['completed', 'failed']), previewText: z.string().max(240) }).strict(),
])
export const productAttentionChangeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('upsert'), value: productAttentionSchema }).strict(),
  z.object({ kind: z.literal('remove'), id: attentionId }).strict(),
])
export type ProductAttentionItem = z.infer<typeof productAttentionSchema>
export type ProductAttentionChange = z.infer<typeof productAttentionChangeSchema>
