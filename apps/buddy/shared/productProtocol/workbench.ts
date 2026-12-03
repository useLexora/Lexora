import { z } from 'zod'
import { productIdSchema } from './scalars'

export const productWorkbenchFilterSchema = z.enum(['all', 'approvals', 'questions', 'unread', 'marked'])
export const productWorkbenchListFields = {
  spaceId: productIdSchema.nullable().optional(),
  filter: productWorkbenchFilterSchema,
}

const count = z.number().int().nonnegative()
export const productWorkbenchOverviewSchema = z.object({
  spaceId: productWorkbenchListFields.spaceId,
  all: count,
  approvals: count,
  questions: count,
  unread: count,
  marked: count,
}).strict()

export type ProductWorkbenchFilter = z.infer<typeof productWorkbenchFilterSchema>
export type ProductWorkbenchOverview = z.infer<typeof productWorkbenchOverviewSchema>
