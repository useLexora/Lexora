import type { WorkspaceProgramRequest } from '../../../shared/spaces/spaceFileApi'
import type { WorkspaceProgramResult } from '../../../shared/spaces/workspaceProgram'
import type { NativeFileEngine } from '../files/NativeFileEngine'
import { isUtf8 } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { lstat, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { BoundedFileReadError } from '../../../platform/filesystem/boundedFileError'
import { containsCanonicalPath, filePaths } from '../../../platform/filesystem/filePaths'
import { readStrictNativeBoundedFile } from '../../../platform/filesystem/nativeBoundedFile'
import { WORKSPACE_PROGRAM_MAX_BYTES, workspaceRelativePathSchema } from '../../../shared/spaces/workspaceProgram'
import { BuddyServiceError } from '../rpc/runtimeRequest'
import { resolveWorkspaceProgram, runWorkspaceProgram } from './workspaceProgramProcess'

interface ProgramContext {
  root: string
  remote: boolean
  cwd: string
  requestedRoot: string
  engine: NativeFileEngine
  signal: AbortSignal
  authorize: () => Promise<unknown>
}

const missing = { kind: 'missing', size: 0, modified: '', executable: false } as const

function localPath(cwd: string, path: string) {
  const target = filePaths.resolveInput(path, cwd)
  if (target === cwd || !containsCanonicalPath(cwd, target))
    throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
  return target
}

async function inspectPath({ cwd, signal }: ProgramContext, path: string) {
  const target = localPath(cwd, path)
  let current = cwd
  for (const part of path.split('/')) {
    signal.throwIfAborted()
    current = join(current, part)
    const entry = await lstat(current, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR')
        return undefined
      throw error
    })
    if (!entry)
      return missing
    if (!entry.isDirectory() && !entry.isFile()) {
      if (current === target)
        return { ...missing, kind: 'other' as const }
      throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
    }
    if (current === target) {
      if (filePaths.sensitiveKey(await realpath(current)) !== filePaths.sensitiveKey(target))
        throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
      return {
        kind: entry.isFile() ? 'file' as const : 'directory' as const,
        size: Number(entry.size),
        modified: entry.mtimeNs.toString(),
        executable: Boolean(entry.mode & 0o111n),
      }
    }
    if (!entry.isDirectory())
      return missing
  }
  throw new BuddyServiceError('VALIDATION_FAILED')
}

async function inspectPaths(context: ProgramContext, paths: string[]) {
  const result = []
  for (let i = 0; i < paths.length; i += 16) {
    const batch = await Promise.allSettled(paths.slice(i, i + 16).map(path => inspectPath(context, path)))
    for (const entry of batch) {
      if (entry.status === 'rejected')
        throw entry.reason
      result.push(entry.value)
    }
  }
  return result
}

async function readText({ cwd, signal }: ProgramContext, path: string) {
  try {
    const bytes = await readStrictNativeBoundedFile(cwd, localPath(cwd, path), WORKSPACE_PROGRAM_MAX_BYTES, signal)
    return bytes.includes(0) || !isUtf8(bytes) ? 'binary' as const : { text: bytes.toString('utf8') }
  }
  catch (error) {
    signal.throwIfAborted()
    if (error instanceof BoundedFileReadError && error.code === 'BOUNDED_FILE_OUTPUT_LIMIT')
      return 'large' as const
    throw error
  }
}

export async function executeWorkspaceProgram({ operation, executable }: WorkspaceProgramRequest, context: ProgramContext): Promise<WorkspaceProgramResult> {
  const { engine, root, signal } = context
  const dispatch = context.remote ? engine.bindWorkspaceProgram(root, context.cwd) : undefined
  if (operation.kind !== 'run' && executable !== undefined)
    throw new BuddyServiceError('VALIDATION_FAILED')
  if (operation.kind === 'listDirectories') {
    await context.authorize()
    // Program clients resume by filename and cannot restart an expired snapshot.
    const { entries, nextCursor } = await engine.list(root, operation.path, operation.cursor, false)
    signal.throwIfAborted()
    const paths = entries.filter(entry => entry.kind === 'directory' && !entry.unavailable && workspaceRelativePathSchema.safeParse(entry.path).success).map(entry => entry.path)
    return { paths, nextCursor }
  }
  const write = operation.kind === 'run' ? [...new Set(operation.write)] : []
  const lease = write.length ? randomUUID() : undefined
  if (lease) {
    const claims = (write.length > 128 ? [''] : write).map(path => ({ root, path, subtree: true }))
    await engine.acquire(lease, claims, true, signal)
  }
  try {
    if (dispatch) {
      await context.authorize()
      return await dispatch(operation, signal, lease)
    }
    if (operation.kind === 'stat')
      return await inspectPaths(context, operation.paths)
    if (operation.kind === 'readText')
      return await readText(context, operation.path)
    if (lease && (await inspectPaths(context, write)).some(entry => entry.kind === 'other'))
      throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
    const program = await resolveWorkspaceProgram(context, operation, executable)
    if (!program)
      return { code: -1, stdout: '', stderr: '', binary: false, truncated: false }
    await context.authorize()
    return await runWorkspaceProgram(program, signal)
  }
  finally {
    if (lease)
      await engine.release(lease, false, context.remote ? signal : undefined)
  }
}
