import { z } from 'zod'

export const workspaceProgramNameSchema = z.string().regex(/^[a-z0-9][a-z0-9_+-]{0,63}$/)
export const WORKSPACE_PROGRAM_MAX_BYTES = 2 * 1024 * 1024

const text = z.string().max(WORKSPACE_PROGRAM_MAX_BYTES)
const argument = z.string().max(131072).refine(value => !value.includes('\0'))
export const workspaceRelativePathSchema = z.string().min(1).max(4096).refine(value =>
  !value.includes('\0') && !value.includes('\\') && !/^[a-z]:/i.test(value)
  && value.split('/').every(part => part && part !== '.' && part !== '..'))
const paths = z.array(workspaceRelativePathSchema).max(550)
const environment = z.record(z.string().regex(/^[a-z_]\w{0,127}$/i), argument)
  .refine(values => Object.keys(values).length <= 64)

export const workspaceProgramOperationSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('run'),
    program: workspaceProgramNameSchema,
    args: z.array(argument).max(2048),
    stdin: text.optional(),
    env: environment.optional(),
    write: paths.optional(),
  }).strict().refine(({ args, env }) => [...args, ...Object.values(env ?? {})].reduce((n, value) => n + value.length, 0) <= WORKSPACE_PROGRAM_MAX_BYTES),
  z.object({ kind: z.literal('listDirectories'), path: z.union([z.literal(''), workspaceRelativePathSchema]), cursor: z.string().max(512).optional() }).strict(),
  z.object({ kind: z.literal('stat'), paths }).strict(),
  z.object({ kind: z.literal('readText'), path: workspaceRelativePathSchema }).strict(),
])
export type WorkspaceProgramOperation = z.infer<typeof workspaceProgramOperationSchema>

export const workspaceProgramResultSchema = z.union([
  z.object({
    code: z.number().int(),
    stdout: text,
    stderr: text,
    binary: z.boolean(),
    truncated: z.boolean(),
  }).strict(),
  z.array(z.object({
    kind: z.enum(['file', 'directory', 'missing', 'other']),
    size: z.number().int().nonnegative(),
    modified: z.string(),
    executable: z.boolean(),
  }).strict()).max(550),
  z.object({ paths: z.array(workspaceRelativePathSchema).max(250), nextCursor: z.string().max(512).nullable() }).strict(),
  z.object({ text }).strict(),
  z.enum(['binary', 'large']),
])
export type WorkspaceProgramResult = z.infer<typeof workspaceProgramResultSchema>
