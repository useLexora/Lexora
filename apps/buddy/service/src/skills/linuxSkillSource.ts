import type { LinuxWorkspace } from '../../../shared/spaces/linuxWorkspace'
import type { LinuxFileTarget, SpaceFileService } from '../spaces/SpaceFileService'
import type { SpaceRecord } from '../storage/spaceRepository'
import type { SkillMetadata } from './SkillPackageCache'
import { opendir } from 'node:fs/promises'
import { basename, dirname, posix } from 'node:path'
import { FileReadError } from '../../../shared/files/fileReadError'
import { linuxWorkspaceKey, linuxWorkspaceOf } from '../../../shared/spaces/linuxWorkspace'
import { isLinuxFileMissing } from '../spaces/linuxFileMutation'
import { createSpaceExecutionContext } from '../spaces/spaceExecutionContext'
import { MAX_SKILL_BYTES, MAX_SKILL_FILES, parseSkillDocument, requireSkillPath, SkillError, skillIdentity } from './skillFiles'

export type LinuxSkillFiles = Pick<SpaceFileService, 'searchLinuxFiles' | 'readLinuxBytes' | 'list' | 'read'>

const roots = ['.agents/skills', '.pi/skills']
const MAX_ENTRIES_PER_SOURCE = 128

export function skillScopeKey(space: SpaceRecord | null) {
  const workspace = linuxWorkspaceOf(space)
  return JSON.stringify([space?.primaryDirectory ?? null, workspace && space ? [linuxWorkspaceKey(workspace), createSpaceExecutionContext(space)] : null])
}

export async function isStandaloneSkill(path: string, allowedRoot: string) {
  if (basename(path) !== 'SKILL.md' || await requireSkillPath(allowedRoot, path) !== path)
    return false
  let found = false
  for await (const entry of await opendir(dirname(path))) {
    if (entry.name !== 'SKILL.md' || !entry.isFile())
      return false
    found = true
  }
  return found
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
  const expected = { root, workspace, binding }
  const target = (path: string): LinuxFileTarget => {
    if (!validRelativePath(path) || !roots.some(source => path === source || path.startsWith(`${source}/`)))
      throw new SkillError('SKILL_INVALID')
    return { spaceId: space.id, directoryId: primary.id, revision: primary.revision, path, expected }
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
      const paths = await Promise.allSettled(roots.map(async (source) => {
        const result = await files.searchLinuxFiles(target(source), { kind: 'find', pattern: '*.md', limit: MAX_SKILL_FILES }).catch((error: unknown) => {
          if (isLinuxFileMissing(error))
            return { entries: [], truncated: false }
          throw new SkillError('SKILL_SOURCE_UNAVAILABLE', { cause: error })
        })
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
      const found: { path: string, id: string, loaded: SkillMetadata | null }[] = []
      const entries = paths.flatMap((result) => {
        if (result.status === 'rejected')
          throw result.reason
        return result.value
      })
      for (let i = 0; i < entries.length; i += 4) {
        const batch = await Promise.all(entries.slice(i, i + 4).map(async (path) => {
          const id = linuxSkillId(workspace, space.id, primary.id, primary.revision, path)
          const document = await readDocument(path).catch(() => null)
          if (!document)
            return { path, id, loaded: null }
          const { name, description, baseDirectory, referenceRevision, revision, manualOnly } = document
          return { path, id, loaded: { path, name, description, baseDirectory, referenceRevision, revision, manualOnly } }
        }))
        found.push(...batch)
      }
      return found
    },
    async listFiles(path: string, relative: string, cursor?: string) {
      const { entries, nextCursor } = await files.list({ ...resource(path, relative), cursor })
      return { entries: entries.map(entry => ({ ...entry, path: posix.join(relative, entry.name) })), nextCursor }
    },
    readFile: (path: string, relative: string) => files.read(resource(path, relative)),
  }
}

function linuxSkillId(workspace: LinuxWorkspace, spaceId: string, directoryId: string, revision: number, path: string) {
  return skillIdentity(JSON.stringify(['linux', linuxWorkspaceKey(workspace), spaceId, directoryId, revision, path]))
}
