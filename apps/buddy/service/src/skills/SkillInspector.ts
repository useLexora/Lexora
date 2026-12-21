import type { DirectoryPage, FileEntry } from '../../../shared/files/filePreview'
import type { LocalSkill, LocalSkillCatalog, SkillDetail, SkillDirectoryRequest, SkillFileTarget } from '../../../shared/skills/skillApi'
import type { BuddyDataPaths } from '../storage/BuddyDataPaths'
import type { SkillRepository } from '../storage/skillRepository'
import type { SpaceRepository } from '../storage/spaceRepository'
import type { LinuxSkillFiles } from './linuxSkillSource'
import type { PluginSkillSource } from './PluginSkillSource'
import { readdir, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, posix } from 'node:path'
import { copyEventSnapshot } from '../../../shared/events/eventSnapshot'
import { inferFileMimeType, isImageMimeType } from '../../../shared/files/fileMimeTypes'
import { FILE_IMAGE_PREVIEW_MAX_BYTES } from '../../../shared/files/filePreview'
import { linuxWorkspaceOf } from '../../../shared/spaces/linuxWorkspace'
import { readFilePreview } from '../files/readFilePreview'
import { resolveMediaPreview } from '../files/resolveMediaPreview'
import { isLinuxSkillPath, linuxSkillSource, skillScopeKey } from './linuxSkillSource'
import { isWithin, readSkillDocument, requireSkillPath, SkillError } from './skillFiles'

interface InspectionOptions {
  agentDirectory: string
  files?: LinuxSkillFiles
  builtinSkillsDirectories?: readonly string[]
  paths: BuddyDataPaths
  repository: SkillRepository
  spaces: SpaceRepository
  plugins: PluginSkillSource
  refresh: (spaceId: string | null) => Promise<LocalSkillCatalog>
}

interface InspectionTarget {
  linux?: NonNullable<ReturnType<typeof linuxSkillSource>>
  skill: LocalSkill
  spaceId: string | null
  scopeKey: string
  root: string
  filePath: string
  installationPath: string | null
}

export class SkillInspector {
  readonly #options: InspectionOptions
  readonly #catalogs = new Map<string | null, { scopeKey: string, catalog: LocalSkillCatalog }>()

  constructor(options: InspectionOptions) {
    this.#options = options
  }

  remember(spaceId: string | null, scopeKey: string, catalog: LocalSkillCatalog) {
    this.#catalogs.set(spaceId, { scopeKey, catalog: copyEventSnapshot(catalog) })
  }

  async get(spaceId: string | null, id: string): Promise<SkillDetail> {
    const target = await this.#target(spaceId, id)
    const document = target.linux ? await target.linux.readDocument(target.filePath) : await readSkillDocument(target.filePath, target.root)
    await this.#assertCurrent(target)
    return copyEventSnapshot({
      skill: { ...target.skill, name: document.name, description: document.description },
      content: document.content,
      body: document.body,
      metadata: document.metadata,
      compatibility: document.compatibility,
    })
  }

  async listFiles(input: SkillDirectoryRequest): Promise<DirectoryPage> {
    const target = await this.#target(input.spaceId, input.id)
    if (basename(target.filePath) !== 'SKILL.md') {
      if (input.path)
        throw new SkillError('SKILL_INVALID')
      return { entries: [{ name: basename(target.filePath), path: basename(target.filePath), kind: 'file', unavailable: false }], nextCursor: null }
    }
    if (target.linux) {
      const page = await target.linux.listFiles(target.filePath, input.path, input.cursor)
      await this.#assertCurrent(target)
      return page
    }
    const path = await this.#filePath(target, input.path)
    const entries = (await readdir(path, { withFileTypes: true }))
      .filter(entry => entry.isFile() || entry.isDirectory() || entry.isSymbolicLink())
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
    const offset = input.cursor ? entries.findIndex(entry => entry.name === input.cursor) + 1 : 0
    const page = entries.slice(offset, offset + 250)
    const files: FileEntry[] = await Promise.all(page.map(async (entry) => {
      const path = input.path ? `${input.path}/${entry.name}` : entry.name
      let kind: FileEntry['kind'] = entry.isDirectory() ? 'directory' : 'file'
      let unavailable = false
      if (entry.isSymbolicLink()) {
        try {
          kind = (await stat(await this.#filePath(target, path))).isDirectory() ? 'directory' : 'file'
        }
        catch { unavailable = true }
      }
      return { path, name: entry.name, kind, unavailable }
    }))
    await this.#assertCurrent(target)
    return { entries: files, nextCursor: offset + page.length < entries.length ? page.at(-1)?.name ?? null : null }
  }

  async readFile(input: SkillFileTarget) {
    const target = await this.#target(input.spaceId, input.id)
    if (target.linux) {
      const preview = await target.linux.readFile(target.filePath, input.path)
      await this.#assertCurrent(target)
      return preview
    }
    const path = await this.#filePath(target, input.path)
    const query = new URLSearchParams({ spaceId: input.spaceId ?? '', id: input.id, path: input.path })
    const preview = await readFilePreview(target.root, path, { image: `lexora-file://skill-preview/?${query}` })
    await this.#assertCurrent(target)
    return preview
  }

  async resolveImage(input: SkillFileTarget) {
    const target = await this.#target(input.spaceId, input.id)
    const path = await this.#filePath(target, input.path)
    if (!isImageMimeType(inferFileMimeType(path)))
      throw new SkillError('SKILL_INVALID')
    const preview = await resolveMediaPreview(target.root, path, { imageBytesLimit: FILE_IMAGE_PREVIEW_MAX_BYTES })
    await this.#assertCurrent(target)
    return preview
  }

  async locateFile(input: SkillFileTarget) {
    const target = await this.#target(input.spaceId, input.id)
    const path = await this.#filePath(target, input.path)
    await this.#assertCurrent(target)
    return { path }
  }

  async #filePath(target: InspectionTarget, path: string) {
    if (target.linux)
      throw new SkillError('SKILL_SOURCE_UNAVAILABLE')
    if (isAbsolute(path) || path.includes('\\') || path.split('/').includes('..') || path.includes('\0'))
      throw new SkillError('SKILL_INVALID')
    if (basename(target.filePath) !== 'SKILL.md' && path !== basename(target.filePath))
      throw new SkillError('SKILL_INVALID')
    return requireSkillPath(target.root, join(target.root, path))
  }

  async #target(spaceId: string | null, id: string): Promise<InspectionTarget> {
    const scopeKey = this.#scopeKey(spaceId)
    let snapshot = this.#catalogs.get(spaceId)
    const listed = snapshot?.catalog.skills.find(skill => skill.id === id)
    if (!snapshot || snapshot.scopeKey !== scopeKey || !listed) {
      await this.#options.refresh(spaceId)
      snapshot = this.#catalogs.get(spaceId)
    }
    const entry = snapshot?.catalog.skills.find(skill => skill.id === id)
    if (!entry)
      throw new SkillError('SKILL_NOT_FOUND')
    if (snapshot?.scopeKey !== scopeKey)
      throw new SkillError('SKILL_CHANGED')
    let skill = entry
    let allowedRoot: string | undefined
    let installationPath: string | null = null
    if (entry.managedBy === 'plugin') {
      allowedRoot = (await this.#options.plugins.assertCurrent(entry, false)).root
    }
    else if (entry.managedBy === 'directory') {
      const space = spaceId ? this.#options.spaces.findById(spaceId) : null
      const directory = space?.primaryDirectory
      if (!directory?.resourcesTrustedAt || directory.revokedAt)
        throw new SkillError('SKILL_NOT_FOUND')
      if (linuxWorkspaceOf(space)) {
        const linux = linuxSkillSource(space, this.#options.files)
        if (!linux || !isLinuxSkillPath(directory.canonicalRoot, skill.filePath))
          throw new SkillError('SKILL_SOURCE_UNAVAILABLE')
        return { skill, spaceId, scopeKey, linux, root: posix.dirname(skill.filePath), filePath: skill.filePath, installationPath }
      }
      const sourceRoot = ['.agents', '.pi'].map(name => join(directory.canonicalRoot, name, 'skills')).find(root => isWithin(root, entry.filePath))
      if (sourceRoot)
        allowedRoot = await requireSkillPath(directory.canonicalRoot, sourceRoot)
    }
    else {
      const record = this.#options.repository.list().find(record => record.id === id)
      if ((!record && entry.managedBy === 'user') || (record?.spaceId && record.spaceId !== spaceId))
        throw new SkillError('SKILL_NOT_FOUND')
      if (record) {
        if (record.path !== entry.filePath)
          throw new SkillError('SKILL_CHANGED')
        installationPath = record.path
        skill = { ...entry, enabled: record.enabled, busy: this.#options.repository.hasActiveRuns(record.spaceId) }
      }
      if (skill.managedBy === 'user') {
        await requireSkillPath(this.#options.paths.root, skill.filePath)
        allowedRoot = this.#options.paths.skillsDirectory(skill.spaceId)
      }
      else if (skill.managedBy === 'external') {
        allowedRoot = await requireSkillPath(this.#options.agentDirectory, join(this.#options.agentDirectory, 'skills'))
      }
      else { allowedRoot = this.#options.builtinSkillsDirectories?.find(root => isWithin(root, skill.filePath)) }
    }
    if (!allowedRoot)
      throw new SkillError('SKILL_NOT_FOUND')
    const root = await requireSkillPath(allowedRoot, dirname(skill.filePath))
    const filePath = await requireSkillPath(root, skill.filePath)
    const target = { skill, spaceId, scopeKey, filePath, root, installationPath }
    await this.#assertCurrent(target)
    return target
  }

  #scopeKey(spaceId: string | null) {
    const space = spaceId ? this.#options.spaces.findById(spaceId) : null
    if (spaceId && (!space || space.revokedAt))
      throw new SkillError('SKILL_NOT_FOUND')
    return skillScopeKey(space)
  }

  async #assertCurrent(target: InspectionTarget) {
    if (this.#scopeKey(target.spaceId) !== target.scopeKey)
      throw new SkillError('SKILL_CHANGED')
    if (target.skill.managedBy === 'plugin') {
      await this.#options.plugins.assertCurrent(target.skill, false)
    }
    else if (target.skill.managedBy !== 'directory') {
      const record = this.#options.repository.list().find(record => record.id === target.skill.id)
      if ((record?.path ?? null) !== target.installationPath)
        throw new SkillError('SKILL_CHANGED')
    }
  }
}
