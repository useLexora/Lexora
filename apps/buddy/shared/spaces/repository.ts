import { z } from 'zod'

export const gitProgramSchema = z.object({
  path: z.string().min(1),
  version: z.string().min(1).max(120),
}).strict()
export type GitProgram = z.infer<typeof gitProgramSchema>
export const gitProgramActionSchema = z.enum(['detect', 'select', 'reset'])
export type GitProgramAction = z.infer<typeof gitProgramActionSchema>

export const repositoryGroupSchema = z.enum(['index', 'working'])
export type RepositoryGroup = z.infer<typeof repositoryGroupSchema>
export const repositoryDiffSchema = z.union([
  z.object({ before: z.string(), after: z.string() }).strict(),
  z.enum(['clean', 'identical', 'conflict', 'binary', 'large']),
])
export type RepositoryDiff = z.infer<typeof repositoryDiffSchema>

const fileStatus = z.enum(['', 'M', 'A', 'D', '?', 'U'])
const snapshot = z.object({
  branch: z.string(),
  changes: z.array(z.object({ path: z.string().min(1).max(4096), index: fileStatus, working: fileStatus })).max(500),
  commits: z.array(z.object({
    id: z.string().length(40),
    summary: z.string().max(600),
    author: z.string().max(200),
    time: z.number(),
    labels: z.array(z.string()).max(4),
    parents: z.array(z.string().length(40)).max(16),
  })).max(200),
  limited: z.boolean(),
}).strict()

export const repositoryStampSchema = z.string().regex(/^[a-f0-9]{64}$/)
const fileAction = z.object({ kind: z.enum(['stage', 'unstage', 'discard']), path: z.string().min(1).max(4096) }).strict()
export const repositoryActionSchema = z.discriminatedUnion('kind', [
  fileAction,
  z.object({ kind: z.literal('commit'), message: z.string().trim().min(1).max(4096).refine(text => !text.includes('\0')) }).strict(),
])
export type RepositoryAction = z.infer<typeof repositoryActionSchema>
export const repositoryActionResultSchema = z.enum(['ok', 'stale', 'identity', 'in_progress', 'policy'])
export type RepositoryActionResult = z.infer<typeof repositoryActionResultSchema> | 'cancelled' | 'failed' | 'denied' | 'unsaved'

export const repositorySnapshotSchema = z.union([snapshot.extend({ stamp: repositoryStampSchema.optional() }).nullable(), z.enum(['git_missing', 'git_invalid'])])

export const repositoryChangesSchema = snapshot.omit({ commits: true }).nullable()
export const repositoryHistorySchema = snapshot.omit({ changes: true }).nullable()
