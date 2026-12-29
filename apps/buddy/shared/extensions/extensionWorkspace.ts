import { z } from 'zod'
import { WORKSPACE_PROGRAM_MAX_BYTES, workspaceRelativePathSchema } from '../spaces/workspaceProgram'

const label = z.string().trim().min(1).max(120)
const text = z.string().max(WORKSPACE_PROGRAM_MAX_BYTES)
export const textComparisonSchema = z.union([
  z.object({ before: text, after: text }).strict(),
  z.enum(['clean', 'identical', 'conflict', 'binary', 'large', 'unavailable']),
])
export type TextComparison = z.infer<typeof textComparisonSchema>
export const workspaceConfirmationSchema = z.object({
  title: z.string().min(1).max(512),
  content: text,
  accept: label,
  destructive: z.boolean().optional(),
}).strict()
export type WorkspaceConfirmation = z.infer<typeof workspaceConfirmationSchema>
export const workspaceFileSchema = z.object({ path: workspaceRelativePathSchema }).strict()
export const workspaceComparisonSchema = workspaceFileSchema.extend({ key: label, label })
export type WorkspaceComparison = z.infer<typeof workspaceComparisonSchema>
export const workspaceDiffReplySchema = z.object({ id: z.uuid(), result: textComparisonSchema }).strict()
export const workspacePreviewSchema = workspaceFileSchema.extend({
  result: textComparisonSchema,
  description: z.string().max(200).optional(),
  backLabel: label.optional(),
  share: z.number().min(0.2).max(0.8).optional(),
})
export type WorkspacePreview = z.infer<typeof workspacePreviewSchema>
