import { z } from 'zod'

export const buddyRunRetrySchema = z.object({
  attempt: z.number().int().positive(),
  maxAttempts: z.union([z.number().int().positive(), z.literal('unlimited')]),
  retryAt: z.iso.datetime().nullable(),
}).strict()

export type BuddyRunRetry = z.infer<typeof buddyRunRetrySchema>

export const buddyToolInputProgressSchema = z.object({
  toolCallId: z.string().min(1).max(1024),
  target: z.string().min(1).max(1024).optional(),
  argumentChars: z.number().int().nonnegative().optional(),
}).strict()

export const buddyRunProgressSchema = z.object({
  phase: z.enum([
    'idle',
    'model_requesting',
    'model_streaming',
    'model_thinking',
    'model_responding',
    'tool_input_generating',
    'tool_input_ready',
    'preparing',
    'awaiting_approval',
    'tool_executing',
  ]),
  toolName: z.string().min(1).max(256).nullable(),
  retry: buddyRunRetrySchema.optional(),
  toolInput: buddyToolInputProgressSchema.optional(),
}).strict().refine(({ phase, toolName, toolInput }) => !toolInput || (
  (phase === 'tool_input_generating' || phase === 'tool_input_ready')
  && (toolName === 'write' || toolName === 'edit' || (toolName === 'codemode' && toolInput.target === undefined))
))

export type BuddyRunProgress = z.infer<typeof buddyRunProgressSchema>
