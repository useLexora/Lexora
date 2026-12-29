import type { RuntimeRequestContract } from '../runtime/apiContract'
import type { DeepReadonly } from '../runtime/apiValidation'
import { z } from 'zod'
import { idSchema } from '../runtime/apiValidation'

const cursor = z.string().min(1).max(4096).nullable()
const identity = {
  conversationId: idSchema,
  branchId: idSchema,
  title: z.string().nullable(),
  spaceId: idSchema.nullable(),
  createdAt: z.string(),
  matchCount: z.number().int().nonnegative(),
}

export const historySearchInputSchema = z.object({
  query: z.string().trim().min(1).max(200),
  scope: z.enum(['active', 'archived']).default('active'),
  spaceId: idSchema.nullable().optional(),
  conversationId: idSchema.optional(),
  branchId: idSchema.optional(),
  nearMessageId: idSchema.optional(),
  matchIndex: z.number().int().nonnegative().optional(),
  cursor: cursor.default(null),
  limit: z.number().int().min(1).max(50).default(50),
}).strict().refine((input) => {
  if (input.branchId && !input.conversationId)
    return false
  if (!input.nearMessageId && input.matchIndex === undefined)
    return true
  return !!input.branchId && !input.cursor && !(input.nearMessageId && input.matchIndex !== undefined)
})

const hit = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('task'), ...identity }).strict(),
  z.object({
    kind: z.literal('message'),
    ...identity,
    messageId: idSchema,
    role: z.enum(['user', 'assistant']),
    snippet: z.string().max(320),
  }).strict(),
])

export const historySearchPageSchema = z.object({
  items: z.array(hit).max(50),
  nextCursor: cursor,
  total: z.number().int().nonnegative(),
  match: z.object({ start: z.number().int().nonnegative(), index: z.number().int().nonnegative() }).strict().optional(),
  indexing: z.boolean(),
}).strict()

export type HistorySearchInput = DeepReadonly<z.input<typeof historySearchInputSchema>>
export type HistorySearchQuery = z.output<typeof historySearchInputSchema>
export type HistorySearchPage = DeepReadonly<z.output<typeof historySearchPageSchema>>
export type HistorySearchHit = HistorySearchPage['items'][number]

export const historySearchRpc = {
  method: 'conversations.searchHistory',
  input: historySearchInputSchema,
  response: historySearchPageSchema,
} as const satisfies RuntimeRequestContract
