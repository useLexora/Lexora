import { z } from 'zod'
import { browserIdSchema } from './primitives'

export const browserDialogSchema = z.object({
  dialogId: browserIdSchema,
  type: z.enum(['alert', 'confirm']),
  expiresAt: z.number().int().positive(),
  message: z.string().trim().min(1).max(240).optional(),
}).strict()

export type BrowserDialog = z.infer<typeof browserDialogSchema>
