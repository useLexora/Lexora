import type { Buffer } from 'node:buffer'
import type { LinuxWorkspace } from '../../../shared/spaces/linuxWorkspace'
import type { LinuxFileTarget, SpaceFileService } from '../spaces/SpaceFileService'
import type { SpaceRecord } from '../storage/spaceRepository'
import type { SkillMetadata } from './SkillPackageCache'
import { posix } from 'node:path'
import { FileReadError } from '../../../shared/files/fileReadError'
import { linuxWorkspaceKey, linuxWorkspaceOf } from '../../../shared/spaces/linuxWorkspace'
import { isLinuxFileMissing } from '../spaces/linuxFileMutation'
import { createSpaceExecutionContext } from '../spaces/spaceExecutionContext'
import { MAX_SKILL_BYTES, parseSkillDocument, SkillError, skillIdentity } from './skillFiles'

export type LinuxSkillFiles = Pick<SpaceFileService, 'linuxProjectResources' | 'readLinuxBytes' | 'list' | 'read'>

const roots = ['.agents/skills', '.pi/skills']
const MAX_ENTRIES_PER_SOURCE = 128
const metadata = new WeakMap<Buffer, SkillMetadata | null>()

function parseMetadata(path: string, bytes: Buffer) {
  const cached = metadata.get(bytes)
  if (cached !== undefined)
    return cached
  const { name, description, baseDirectory, referenceRevision, manualOnly } = parseSkillDocument(path, bytes, posix)
  const loaded = description ? { path, name, description, baseDirectory, referenceRevision, revision: referenceRevision, manualOnly } : null
  metadata.set(bytes, loaded)
  return loaded
}

export function skillScopeKey(space: SpaceRecord | null) {
  const workspace = linuxWorkspaceOf(space)
  return JSON.stringify([space?.primaryDirectory ?? null, workspace && space ? [linuxWorkspaceKey(workspace), createSpaceExecutionContext(space)] : null])
}

function validRelativePath(path: string) {
  return !path.includes('\\') && !path.includes('\0') && !path.split('/').some(part => !part || part === '.' || part === '..')
}

export function isLinuxSkillPath(cwd: string, path: string) {
  const relative = posix.relative(cwd, path)
  return posix.isAbsolute(cwd) && posix.isAbsolute(path) && posix.join(cwd, relative) === path && validRelativePath(relative)
    && roots.some(root => relative.startsWith(`${root}/`) && (posix.basename(path) === 'SKILL.md' || (posix.dirname(relative) === root && path.endsWith('.md'))))
}

export function linuxSkillSource(space: SpaceRecord | null, files?: LinuxSkillFiles) {
  const workspace = linuxWorkspaceOf(space)
  const primary = space?.primaryDirectory
  if (!files || !workspace || !space || space.revokedAt || !primary?.resourcesTrustedAt || primary.revokedAt)
    return null
  const root = primary.canonicalRoot
  const binding = createSpaceExecutionContext(space)
  const directory = { spaceId: space.id, directoryId: primary.id, revision: primary.revision, path: '', expected: { root, workspace, binding } }
  const target = (path: string): LinuxFileTarget => {
    if (!validRelativePath(path) || !roots.some(source => path === source || path.startsWith(`${source}/`)))
      throw new SkillError('SKILL_INVALID')
    return { ...directory, path }
  }
  const readDocument = async (path: string) => {
    if (!isLinuxSkillPath(root, path))
      throw new SkillError('SKILL_INVALID')
    const content = await files.readLinuxBytes(target(posix.relative(root, path)), MAX_SKILL_BYTES).catch((error: unknown) => {
      if (isLinuxFileMissing(error))
        throw new SkillError('SKILL_NOT_FOUND')
      if (error instanceof FileReadError && error.code === 'FILE_TOO_LARGE')
        throw new SkillError('SKILL_TOO_LARGE')
      throw new SkillError('SKILL_SOURCE_UNAVAILABLE', { cause: error })
    })
    const document = parseSkillDocument(path, content, posix)
    if (!document.description)
      throw new SkillError('SKILL_INVALID')
    return { ...document, revision: document.referenceRevision }
  }
  const resource = (path: string, relative: string) => {
    if (!isLinuxSkillPath(root, path) || (relative && !validRelativePath(relative)) || (posix.basename(path) !== 'SKILL.md' && relative !== posix.basename(path)))
      throw new SkillError('SKILL_INVALID')
    return target(posix.join(posix.relative(root, posix.dirname(path)), relative))
  }
  return {
    readDocument,
    async discover() {
      const resources = await files.linuxProjectResources(directory).catch(unavailable)
      const paths = await Promise.allSettled(roots.map(async (source) => {
        const result = await resources.index(source).catch(unavailable)
        if (result.truncated)
          throw new SkillError('SKILL_TOO_LARGE')
        const entries = new Set(result.entries.filter(path => validRelativePath(path) && path.split('/').length <= 17))
        if (entries.has('SKILL.md'))
          return [posix.join(root, source, 'SKILL.md')]
        const selected = [...entries].filter((path) => {
          if (posix.basename(path) !== 'SKILL.md' && (path.includes('/') || !path.endsWith('.md')))
            return false
          for (let parent = posix.dirname(path); parent !== '.'; parent = posix.dirname(parent)) {
            if (entries.has(posix.join(posix.dirname(parent), 'SKILL.md')))
              return false
          }
          return true
        })
        if (selected.length > MAX_ENTRIES_PER_SOURCE)
          throw new SkillError('SKILL_TOO_LARGE')
        return selected.map(path => posix.join(root, source, path))
      }))
      const entries = paths.flatMap((result) => {
        if (result.status === 'rejected')
          throw result.reason
        return result.value
      })
      const documents = await resources.read(entries.map(path => posix.relative(root, path)), MAX_SKILL_BYTES).catch(unavailable)
      return entries.map((path, index) => {
        const id = linuxSkillId(workspace, space.id, primary.id, primary.revision, path)
        const document = documents[index]
        const loaded = document && typeof document !== 'string' ? parseMetadata(path, document.bytes) : null
        return { path, id, loaded }
      })
    },
    async listFiles(path: string, relative: string, cursor?: string) {
      const { entries, nextCursor } = await files.list({ ...resource(path, relative), cursor })
      return { entries: entries.map(entry => ({ ...entry, path: posix.join(relative, entry.name) })), nextCursor }
    },
    readFile: (path: string, relative: string) => files.read(resource(path, relative)),
  }
}

function unavailable(cause: unknown): never {
  throw new SkillError('SKILL_SOURCE_UNAVAILABLE', { cause })
}

function linuxSkillId(workspace: LinuxWorkspace, spaceId: string, directoryId: string, revision: number, path: string) {
  return skillIdentity(JSON.stringify(['linux', linuxWorkspaceKey(workspace), spaceId, directoryId, revision, path]))
}
