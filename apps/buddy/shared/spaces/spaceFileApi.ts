import type { RuntimeRequestContract } from '../runtime/apiContract'
import type { DeepReadonly } from '../runtime/apiValidation'
import { z } from 'zod'
import { directoryPageSchema, fileEntrySchema, filePreviewSchema } from '../files/filePreview'
import { mediaPreviewLocationSchema } from '../files/mediaPreview'
import { idSchema } from '../runtime/apiValidation'
import { gitProgramSchema, repositoryActionResultSchema, repositoryActionSchema, repositoryDiffSchema, repositoryGroupSchema, repositorySnapshotSchema, repositoryStampSchema } from './repository'
import { workspaceProgramOperationSchema, workspaceProgramResultSchema } from './workspaceProgram'

export const spaceFileTargetSchema = z.object({
  spaceId: idSchema,
  directoryId: idSchema,
  revision: z.number().int().positive(),
  path: z.string().max(4096),
}).strict()

export const spaceFileEntrySchema = fileEntrySchema
export const spaceDirectoryPageSchema = directoryPageSchema
export const spaceFilePreviewSchema = filePreviewSchema

export const spaceTextDocumentSchema = z.object({
  text: z.string().max(1024 * 1024),
  etag: z.string().length(64),
}).strict()
export type SpaceTextDocument = z.infer<typeof spaceTextDocumentSchema>
export const spaceSaveDocumentSchema = spaceFileTargetSchema.extend({
  text: z.string().max(1024 * 1024),
  etag: z.string().length(64),
  operationId: z.string().uuid(),
}).strict()
export type SpaceSaveDocument = z.infer<typeof spaceSaveDocumentSchema>
export const spaceSaveResultSchema = z.object({
  status: z.enum(['saved', 'conflict']),
  document: spaceTextDocumentSchema,
}).strict()
export type SpaceSaveResult = z.infer<typeof spaceSaveResultSchema>

export const spaceFileLocationSchema = z.object({
  shellPath: z.string().nullable().optional(),
  path: z.string().min(1),
  kind: z.enum(['directory', 'file']),
}).strict()

export type SpaceFileTarget = z.infer<typeof spaceFileTargetSchema>
export type LocalSpaceFileEntry = DeepReadonly<z.infer<typeof spaceFileEntrySchema>>
export type LocalSpaceDirectoryPage = DeepReadonly<z.infer<typeof spaceDirectoryPageSchema>>
export type LocalSpaceFilePreview = DeepReadonly<z.infer<typeof spaceFilePreviewSchema>>
export type SpaceDirectoryRequest = z.infer<typeof spaceDirectoryRequestSchema>

export const spaceDirectoryRequestSchema = spaceFileTargetSchema.extend({ cursor: z.string().max(512).optional() }).strict()

export const spaceFileActionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('createFile') }).strict(),
  z.object({ kind: z.literal('createDirectory') }).strict(),
  z.object({ kind: z.literal('rename'), destination: z.string().min(1).max(4096) }).strict(),
  z.object({ kind: z.literal('copy'), destination: spaceFileTargetSchema }).strict(),
  z.object({ kind: z.literal('move'), destination: spaceFileTargetSchema }).strict(),
  z.object({ kind: z.literal('trash') }).strict(),
  z.object({ kind: z.literal('restore'), originalOperationId: z.string().uuid() }).strict(),
])
export const spaceFileMutationSchema = spaceFileTargetSchema.extend({
  operationId: z.string().uuid(),
  action: spaceFileActionSchema,
}).strict()
export type SpaceFileMutation = z.infer<typeof spaceFileMutationSchema>
export const spaceFileOperationSchema = z.object({
  operationId: z.string().uuid(),
  kind: z.string(),
  path: z.string().nullable(),
  destination: z.string().nullable(),
  temporaryPath: z.string().nullable(),
  status: z.enum(['prepared', 'executing', 'applied', 'not-applied', 'needs-recovery', 'acknowledged']),
  error: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
  restorable: z.boolean(),
}).strict()
export type SpaceFileOperation = z.infer<typeof spaceFileOperationSchema>
export const spaceFileOperationRequestSchema = spaceFileTargetSchema.extend({ operationId: z.string().uuid() }).strict()
export const spaceFilesChanged = {
  method: 'spaceFiles.changed',
  params: z.object({ spaceId: idSchema, directoryId: idSchema, directoryRevision: z.number().int().positive(), revision: z.number().int().positive(), operationId: z.string(), kind: z.enum(['saved', 'conflict', 'response-denied', 'changed']) }).strict(),
}
export type SpaceFilesChange = z.infer<typeof spaceFilesChanged.params>

export const fileSearchSchema = spaceFileTargetSchema.extend({
  path: z.literal(''),
  session: z.uuid(),
  query: z.string().max(256),
  names: z.boolean(),
  caseSensitive: z.boolean(),
  regexp: z.boolean(),
  wholeWord: z.boolean().optional(),
  include: z.string().max(512).optional(),
  exclude: z.string().max(512).optional(),
  disregardIgnore: z.boolean().optional(),
  paths: z.array(z.string().min(1).max(4096)).max(2048).optional(),
  replacement: z.string().max(256).optional(),
  preserveCase: z.boolean().optional(),
})
export const fileSearchResultSchema = z.object({
  hits: z.array(z.object({
    path: z.string().min(1).max(4096),
    line: z.number().int().positive().optional(),
    column: z.number().int().positive().optional(),
    length: z.number().int().nonnegative().optional(),
    text: z.string().max(400).optional(),
    offset: z.number().int().nonnegative().optional(),
    edit: z.object({ etag: z.string().length(64), start: z.number().int().nonnegative(), text: z.string().max(4096) }).strict().optional(),
  }).strict()).max(300),
  limited: z.boolean(),
  invalid: z.boolean().optional(),
}).strict()
export type FileSearch = z.infer<typeof fileSearchSchema>
export type FileSearchResult = z.infer<typeof fileSearchResultSchema>

const gitProgramRequestSchema = z.object({ executable: z.string().min(1).max(4096).optional() }).strict()
export const repositoryRequestSchema = spaceFileTargetSchema.extend({ path: z.literal(''), history: z.boolean() })
export const repositoryDiffRequestSchema = spaceFileTargetSchema.extend({ path: z.string().min(1).max(4096), group: repositoryGroupSchema })
export type RepositoryDiffRequest = z.infer<typeof repositoryDiffRequestSchema>
export const repositoryActionRequestSchema = spaceFileTargetSchema.extend({ path: z.literal(''), stamp: repositoryStampSchema, action: repositoryActionSchema })
export type RepositoryActionRequest = z.infer<typeof repositoryActionRequestSchema>
export const repositoryServiceRequestSchema = repositoryRequestSchema.extend(gitProgramRequestSchema.shape)
export { repositorySnapshotSchema }
export type RepositoryRequest = z.infer<typeof repositoryRequestSchema>
export type RepositorySnapshot = z.infer<typeof repositorySnapshotSchema>

const workspaceProgramRequestSchema = z.object({
  target: spaceFileTargetSchema.extend({ path: z.literal('') }),
  operation: workspaceProgramOperationSchema,
  executable: z.string().min(1).max(4096).optional(),
}).strict().refine(({ operation, executable }) => {
  if (executable === undefined)
    return true
  if (operation.kind !== 'run' || executable.includes('\0'))
    return false
  if (/^[a-z]:[\\/]/i.test(executable))
    return executable.split(/[\\/]/).at(-1)?.toLowerCase() === `${operation.program}.exe`
  return executable.startsWith('/') && executable.split('/').at(-1) === operation.program
})
export type WorkspaceProgramRequest = z.infer<typeof workspaceProgramRequestSchema>

export const spaceFilesRpc = {
  workspaceProgram: { method: 'spaceFiles.workspaceProgram', input: workspaceProgramRequestSchema, response: workspaceProgramResultSchema },
  gitProgram: { method: 'spaceFiles.gitProgram', input: gitProgramRequestSchema, response: gitProgramSchema.nullable() },
  repositoryDiff: { method: 'spaceFiles.repositoryDiff', input: repositoryDiffRequestSchema.extend(gitProgramRequestSchema.shape), response: repositoryDiffSchema },
  repositoryAction: { method: 'spaceFiles.repositoryAction', input: repositoryActionRequestSchema.extend(gitProgramRequestSchema.shape), response: repositoryActionResultSchema },
  repository: { method: 'spaceFiles.repository', input: repositoryServiceRequestSchema, response: repositorySnapshotSchema },
  search: { method: 'spaceFiles.search', input: fileSearchSchema, response: fileSearchResultSchema },
  resolveMedia: { method: 'spaceFiles.resolveMedia', input: spaceFileTargetSchema, response: mediaPreviewLocationSchema },
  mutate: { method: 'spaceFiles.mutate', input: spaceFileMutationSchema, response: spaceFileOperationSchema },
  history: { method: 'spaceFiles.history', input: spaceFileTargetSchema, response: z.array(spaceFileOperationSchema) },
  query: { method: 'spaceFiles.query', input: spaceFileOperationRequestSchema, response: spaceFileOperationSchema.nullable() },
  acknowledge: { method: 'spaceFiles.acknowledge', input: spaceFileOperationRequestSchema, response: spaceFileOperationSchema },
  cancel: { method: 'spaceFiles.cancel', input: spaceFileOperationRequestSchema, response: z.null() },
  readDocument: { method: 'spaceFiles.readDocument', input: spaceFileTargetSchema, response: spaceTextDocumentSchema },
  saveDocument: { method: 'spaceFiles.saveDocument', input: spaceSaveDocumentSchema, response: spaceSaveResultSchema },
  list: { method: 'spaceFiles.list', input: spaceDirectoryRequestSchema, response: spaceDirectoryPageSchema },
  read: { method: 'spaceFiles.read', input: spaceFileTargetSchema, response: spaceFilePreviewSchema },
  locate: { method: 'spaceFiles.locate', input: spaceFileTargetSchema, response: spaceFileLocationSchema },
} as const satisfies Record<string, RuntimeRequestContract>
