import type { Event, ListenerErrorHandler } from '../../../shared/events/Emitter'
import type { LocalSkill, LocalSkillCatalog, SkillDirectoryRequest, SkillFileTarget, SkillInstallPreview, SkillOrigin, SkillPreviewInput, SkillReference } from '../../../shared/skills/skillApi'
import type { LinuxWorkspace } from '../../../shared/spaces/linuxWorkspace'
import type { RuntimeRequestRegistrar } from '../rpc/runtimeRequest'
import type { BuddyDataPaths } from '../storage/BuddyDataPaths'
import type { SkillInstallation, SkillRepository } from '../storage/skillRepository'
import type { SpaceRecord, SpaceRepository } from '../storage/spaceRepository'
import type { DesktopSkillReference } from './desktopSkill'
import type { LinuxSkillFiles } from './linuxSkillSource'
import type { PluginSkillProvider } from './PluginSkillSource'
import type { SkillEvent, SkillEventDetails } from './skillEvents'
import type { LoadedSkill } from './skillFiles'
import type { ResolvedSkill, SkillMetadata } from './SkillPackageCache'
import type { SkillSourceVersion } from './SkillSourceCache'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, realpath, rm } from 'node:fs/promises'
import { basename, dirname, join, posix, relative } from 'node:path'
import { Emitter, filterEvent } from '../../../shared/events/Emitter'
import { copyEventSnapshot } from '../../../shared/events/eventSnapshot'
import { extensionCommandNamespace } from '../../../shared/extensions/extensionCommands'
import { BUDDY_BUILTIN_SKILLS } from '../../../shared/platform'
import { isSkillAvailable, skillInvocationName, skillsRpc } from '../../../shared/skills/skillApi'
import { linuxWorkspaceOf, sameLinuxWorkspace } from '../../../shared/spaces/linuxWorkspace'
import { registerRuntimeRequest } from '../rpc/runtimeRequest'
import { assertDesktopSkillEntry, assertDesktopSkillText, isDesktopSkillPath } from './desktopSkill'
import { linuxSkillSource, skillScopeKey } from './linuxSkillSource'
import { pluginSkillReferenceRevision, PluginSkillSource } from './PluginSkillSource'
import { validateSkillForAuthoring } from './skillAuthoringValidation'
import { discoverSkillFiles, readSkill, requireSkillPath, SkillError, skillIdentity } from './skillFiles'
import { prepareSkillSource, writeSkillFiles } from './skillImport'
import { SkillInspector } from './SkillInspector'
import { SkillPackageCache } from './SkillPackageCache'
import { SkillSourceCache } from './SkillSourceCache'

export interface BuddySkillResolution {
  readonly desktopSkills?: readonly DesktopSkillReference[]
  readonly diagnostics: LocalSkillCatalog['diagnostics']
  readonly paths: readonly string[]
  readonly readRoots: readonly string[]
  readonly references: readonly SkillReference[]
  readonly revision: string
  readonly skills: readonly LocalSkill[]
}

export interface BuddyMaterializedSkill {
  baseDirectory: string | null
  body: string
  filePath: string | null
  name: string
  reference: SkillReference
}

type SkillSelection = string | SkillReference | { requiredId: string }
type SkillTarget = (LinuxWorkspace & { cwd?: string, scopeKey?: string }) | null

export function skillTargetForSpace(space: SpaceRecord | null): SkillTarget {
  const workspace = linuxWorkspaceOf(space)
  return workspace ? { ...workspace, scopeKey: skillScopeKey(space) } : null
}

interface SkillServiceOptions {
  agentDirectory: string
  files?: LinuxSkillFiles
  builtinSkillsDirectories?: readonly string[]
  pluginSkills?: PluginSkillProvider
  spaces: SpaceRepository
  repository: SkillRepository
  paths: BuddyDataPaths
  onListenerError?: ListenerErrorHandler
  onCleanupFailure?: () => void
}

interface Candidate {
  unavailableOnLinux?: boolean
  pluginRoot?: string
  allowedRoot: string | null
  entry: LocalSkill
  loaded: SkillMetadata | null
  priority: number
  referenceRevision: string
}

interface ResolvedCatalog {
  readonly linux: boolean
  readonly projectError?: SkillError['code']
  readonly candidates: readonly Readonly<Candidate>[]
  readonly catalog: LocalSkillCatalog
  readonly sources: readonly SkillSourceVersion[]
}

interface ImportPreview {
  result: SkillInstallPreview
  directory: string
  candidates: Map<string, { loaded: LoadedSkill, sourcePath: string, existing: SkillInstallation | undefined, existingRevision: string | undefined }>
  createdAt: number
}

export class SkillService {
  readonly #options: SkillServiceOptions
  readonly #previews = new Map<string, ImportPreview>()
  readonly #preparing = new Set<string>()
  readonly #inspector: SkillInspector
  readonly #plugins: PluginSkillSource
  readonly #packages = new SkillPackageCache()
  readonly #sources = new SkillSourceCache(this.#packages, () => this.#sourceChanged())
  readonly #resolutions = new Map<string, Promise<ResolvedCatalog>>()
  readonly #resolved = new Map<string, { key: string, result: ResolvedCatalog }>()
  readonly #accepted = new Map<string, string>()
  readonly #resources = new Map<string | null, BuddySkillResolution>()
  readonly #scopeGenerations = new Map<string | null, number>()
  readonly #cleanupStates = new Map<string, Extract<SkillEvent, { type: 'cleanup' }>['status']>()
  readonly #events: Emitter<SkillEvent>
  readonly sourceId = randomUUID()
  #mutation: Promise<unknown> = Promise.resolve()
  #generation = 0
  #globalGeneration = 0
  #sequence = 0
  #disposed = false
  #quiescing = false
  #refreshTimer: ReturnType<typeof setTimeout> | undefined
  readonly #operations = new Set<Promise<unknown>>()

  constructor(options: SkillServiceOptions) {
    this.#options = options
    this.#events = new Emitter(options.onListenerError ?? (() => console.error('SKILL_OBSERVER_FAILED')))
    this.#plugins = new PluginSkillSource(options.pluginSkills, () => this.#sourceChanged())
    this.#inspector = new SkillInspector({ ...options, plugins: this.#plugins, refresh: spaceId => this.list(spaceId, true) })
  }

  readonly onDidChange: Event<SkillEvent> = (listener, options) => this.#events.event(listener, options)
  readonly onDidCommitInstallation = filterEvent(this.onDidChange, (event): event is Extract<SkillEvent, { type: 'installation' }> => event.type === 'installation')
  readonly onDidAcceptCatalog = filterEvent(this.onDidChange, (event): event is Extract<SkillEvent, { type: 'catalog' }> => event.type === 'catalog')
  readonly onDidChangeResources = filterEvent(this.onDidChange, (event): event is Extract<SkillEvent, { type: 'resources' }> => event.type === 'resources')
  readonly onDidCleanup = filterEvent(this.onDidChange, (event): event is Extract<SkillEvent, { type: 'cleanup' }> => event.type === 'cleanup')

  resourceSnapshots(): readonly { readonly spaceId: string | null, readonly resolution: BuddySkillResolution }[] {
    return Object.freeze([...this.#resources].map(([spaceId, resolution]) => Object.freeze({ spaceId, resolution })))
  }

  initialize() {
    this.#options.repository.pruneApplicationSkills(BUDDY_BUILTIN_SKILLS)
  }

  startMaintenance() {
    if (this.#quiescing)
      return
    // Installed revisions share the mutation queue; preview garbage never gates installs.
    void this.#mutate(() => this.#cleanup()).catch(() => this.#options.onCleanupFailure?.())
    void this.#cleanupImports().catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT' && !this.#quiescing)
        this.#options.onCleanupFailure?.()
    })
  }

  async #importRoot() {
    const imports = join(this.#options.paths.root, 'skill-imports')
    if (!(await lstat(imports)).isDirectory())
      throw new SkillError('SKILL_INVALID')
    return requireSkillPath(this.#options.paths.root, imports)
  }

  async #cleanupImports() {
    const imports = await this.#importRoot()
    const entries = await readdir(imports, { withFileTypes: true })
    let failed = false
    for (const entry of entries) {
      if (this.#quiescing)
        return
      if (!entry.isDirectory() || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(entry.name))
        continue
      // A concurrent preview reserves its id before mkdir, not just once it is published.
      if (this.#preparing.has(entry.name) || this.#previews.has(entry.name))
        continue
      try {
        await this.#track(() => rm(join(imports, entry.name), { recursive: true, force: true }))
      }
      catch {
        failed = true
      }
    }
    if (failed)
      this.#options.onCleanupFailure?.()
  }

  list(spaceId: string | null, metadataOnly = false, forceReload = false): Promise<LocalSkillCatalog> {
    if (this.#quiescing)
      return Promise.reject(new SkillError('SKILL_CHANGED'))
    if (forceReload) {
      this.#sources.clear()
      this.#invalidateResolutions(null, true)
    }
    return this.#list(spaceId, metadataOnly)
  }

  #list(spaceId: string | null, metadataOnly = false): Promise<LocalSkillCatalog> {
    return this.#track(async () => {
      if (!metadataOnly)
        this.#invalidateResolutions(spaceId)
      return (await this.#resolve(spaceId, metadataOnly)).catalog
    })
  }

  loadForSpace(spaceId: string | null, expected?: SkillTarget): Promise<BuddySkillResolution> {
    return this.#track(async () => {
      const target = skillTargetForSpace(this.#requireSpace(spaceId))
      const catalog = await this.#resolve(spaceId, true, expected)
      const accepted = this.#resolved.get(this.#resolutionCacheId(spaceId, true))
      const resolution = (accepted?.result === catalog ? this.#resources.get(spaceId) : undefined) ?? this.#sessionResolution(catalog)
      if (!target || !spaceId || !catalog.linux || catalog.projectError)
        return resolution
      const desktopSkills = catalog.candidates
        .filter(({ entry }) => entry.managedBy !== 'directory' && isSkillAvailable(entry))
        .map(({ entry }) => this.#desktopSkill(spaceId, target, entry))
      return Object.freeze({ ...resolution, desktopSkills: Object.freeze(desktopSkills) })
    })
  }

  #desktopSkill(spaceId: string, target: NonNullable<SkillTarget>, entry: LocalSkill): DesktopSkillReference {
    let packageRevision: string | undefined
    const owner: DesktopSkillReference['owner'] = entry.plugin ? `plugin:${entry.plugin.extensionId}` : entry.managedBy === 'application' ? 'application' : entry.spaceId ? 'space' : 'global'
    return Object.freeze({
      ...reference(entry),
      description: entry.description,
      owner,
      manualOnly: entry.status === 'manual_only',
      read: (path: string, signal: AbortSignal) => this.#track(async () => {
        signal.throwIfAborted()
        if (this.#quiescing)
          throw new SkillError('SKILL_CHANGED')
        if (!isDesktopSkillPath(path))
          throw new SkillError('SKILL_INVALID')
        const { candidates, linux, projectError } = await this.#resolve(spaceId, true, target, true)
        const candidate = candidates.find(item => item.entry.id === entry.id)
        if (!linux || projectError || !candidate || !isSkillAvailable(candidate.entry)
          || candidate.entry.managementRevision !== entry.managementRevision || candidate.entry.status !== entry.status) {
          throw new SkillError('SKILL_CHANGED')
        }
        const state = this.#resolutionKey(spaceId, true)
        const generation = this.#currentGeneration(spaceId)
        const loaded = await this.#loadInstalledSkill(candidate, true)
        if (loaded.referenceRevision !== candidate.loaded?.referenceRevision)
          throw new SkillError('SKILL_CHANGED')
        const text = path === 'SKILL.md' ? loaded.body : await this.#packages.readDesktopResource(loaded, path, signal)
        assertDesktopSkillText(text, this.#privateRoots(candidate))
        if (entry.plugin)
          await this.#plugins.assertCurrent(entry, true)
        signal.throwIfAborted()
        if (this.#quiescing || this.#currentGeneration(spaceId) !== generation || this.#resolutionKey(spaceId, true) !== state || (packageRevision && packageRevision !== loaded.revision))
          throw new SkillError('SKILL_CHANGED')
        packageRevision = loaded.revision
        return text
      }),
    })
  }

  #privateRoots({ entry, allowedRoot, pluginRoot }: Readonly<Candidate>): string[] {
    const roots = [this.#options.paths.root, this.#options.agentDirectory]
    if (allowedRoot)
      roots.push(allowedRoot)
    if (entry.origin?.kind === 'directory')
      roots.push(entry.origin.location)
    if (pluginRoot)
      roots.push(pluginRoot)
    return roots
  }

  async #loadInstalledSkill(candidate: Readonly<Candidate>, linux: boolean) {
    const { entry, allowedRoot } = candidate
    if (!allowedRoot)
      throw new SkillError('SKILL_NOT_FOUND')
    if (entry.plugin)
      await this.#plugins.assertCurrent(entry, true)
    if (await realpath(allowedRoot) !== allowedRoot)
      throw new SkillError('SKILL_CHANGED')
    if (linux)
      await assertDesktopSkillEntry(entry, allowedRoot)
    const loaded = await this.#packages.load(entry.filePath, allowedRoot)
    if (linux) {
      if (entry.managedBy === 'user') {
        const installation = this.#record(entry.id)
        if (!installation.enabled || installation.revision !== loaded.revision || installation.path !== loaded.path
          || dirname(dirname(dirname(loaded.path))) !== join(allowedRoot, entry.id)) {
          throw new SkillError('SKILL_CHANGED')
        }
      }
      assertDesktopSkillText(loaded.body, this.#privateRoots(candidate))
    }
    return loaded
  }

  materializeForSpace(spaceId: string | null, selections: readonly SkillSelection[], expected?: SkillTarget): Promise<BuddyMaterializedSkill[]> {
    if (this.#quiescing)
      return Promise.reject(new SkillError('SKILL_CHANGED'))
    const request = copyEventSnapshot(selections)
    return this.#track(() => this.#materializeForSpace(spaceId, request, expected))
  }

  async #materializeForSpace(spaceId: string | null, selections: readonly SkillSelection[], expected?: SkillTarget): Promise<BuddyMaterializedSkill[]> {
    if (!selections.length)
      return []
    const scope = skillScopeKey(this.#requireSpace(spaceId))
    const { candidates, linux, projectError } = await this.#resolve(spaceId, true, expected, true)
    const space = this.#requireSpace(spaceId)
    if (scope !== skillScopeKey(space))
      throw new SkillError('SKILL_CHANGED')
    const state = this.#resolutionKey(spaceId, true)
    const project = linux ? linuxSkillSource(space, this.#options.files) : null
    const selected = new Map<string, BuddyMaterializedSkill>()
    for (const selection of selections) {
      const matches = candidates.filter(item => typeof selection === 'string'
        ? (isSkillAvailable(item.entry) || (item.unavailableOnLinux && item.entry.status === 'invalid')) && skillInvocationName(item.entry) === selection
        : item.entry.id === ('requiredId' in selection ? selection.requiredId : selection.id))
      if (matches.length > 1)
        throw new SkillError('SKILL_NAME_COLLISION')
      const candidate = matches[0]
      if (projectError && (typeof selection === 'string' || !candidate))
        throw new SkillError(projectError)
      if (!candidate)
        throw new SkillError('SKILL_NOT_FOUND')
      if (candidate.unavailableOnLinux)
        throw new SkillError('SKILL_SOURCE_UNAVAILABLE')
      if (!isSkillAvailable(candidate.entry))
        throw new SkillError('SKILL_CHANGED')
      const name = skillInvocationName(candidate.entry)
      const remote = linux && candidate.entry.managedBy === 'directory'
      let loaded: ResolvedSkill
      try {
        if (remote) {
          if (!project)
            throw new SkillError('SKILL_SOURCE_UNAVAILABLE')
          loaded = await project.readDocument(candidate.entry.filePath)
        }
        else {
          loaded = await this.#loadInstalledSkill(candidate, linux)
        }
      }
      catch (error) {
        if (!linux)
          this.#sources.clear()
        this.#invalidateResolutions(spaceId)
        throw error
      }
      if (loaded.referenceRevision !== (candidate.loaded?.referenceRevision ?? candidate.referenceRevision)) {
        if (!remote)
          this.#sources.clear()
        this.#invalidateResolutions(spaceId)
        throw new SkillError('SKILL_CHANGED')
      }
      if (typeof selection !== 'string' && !('requiredId' in selection) && (
        selection.id !== candidate.entry.id
        || selection.name !== name
        || (selection.revision !== candidate.referenceRevision && (candidate.entry.plugin || selection.revision !== loaded.revision))
        || (selection.packageRevision && (remote || selection.packageRevision !== loaded.revision))
      )) {
        throw new SkillError('SKILL_CHANGED')
      }
      if (candidate.entry.plugin)
        await this.#plugins.assertCurrent(candidate.entry, true)
      selected.set(candidate.entry.id, {
        name,
        body: loaded.body,
        filePath: linux && !remote ? null : candidate.entry.filePath,
        baseDirectory: linux && !remote ? null : loaded.baseDirectory,
        reference: reference(candidate.entry, candidate.referenceRevision, remote ? undefined : loaded.revision),
      })
    }
    if (this.#resolutionKey(spaceId, true) !== state)
      throw new SkillError('SKILL_CHANGED')
    return [...selected.values()]
  }

  get(spaceId: string | null, id: string) {
    return this.#inspector.get(spaceId, id)
  }

  listFiles(input: SkillDirectoryRequest) {
    return this.#inspector.listFiles(input)
  }

  readFile(input: SkillFileTarget) {
    return this.#inspector.readFile(input)
  }

  resolveImage(input: SkillFileTarget) {
    return this.#inspector.resolveImage(input)
  }

  locateFile(input: SkillFileTarget) {
    return this.#inspector.locateFile(input)
  }

  setEnabled(input: { spaceId: string | null, id: string, enabled: boolean, revision: string }) {
    input = copyEventSnapshot(input)
    return this.#mutate(async () => {
      await this.#currentSkill(input.spaceId, input.id, input.revision, 'enable')
      const record = this.#record(input.id)
      if (record.enabled === input.enabled)
        return (await this.#resolve(input.spaceId, true)).catalog
      this.#options.repository.save({ ...record, enabled: input.enabled, updatedAt: new Date().toISOString() })
      this.#installationCommitted(input.spaceId, 'enabled', [record.id])
      return this.#list(input.spaceId, true)
    })
  }

  remove(input: { spaceId: string | null, id: string, revision: string }) {
    input = copyEventSnapshot(input)
    return this.#mutate(async () => {
      const skill = await this.#currentSkill(input.spaceId, input.id, input.revision, 'remove')
      this.#assertIdle(skill.spaceId)
      this.#options.repository.remove(input.id)
      this.#installationCommitted(input.spaceId, 'removed', [input.id])
      await this.#cleanup()
      return this.#list(input.spaceId, true)
    })
  }

  preview(input: SkillPreviewInput, mode: 'import' | 'authoring' = 'import'): Promise<SkillInstallPreview> {
    if (this.#quiescing)
      return Promise.reject(new SkillError('SKILL_CHANGED'))
    const request = copyEventSnapshot(input)
    return this.#track(() => this.#preview(request, mode))
  }

  async #preview(input: SkillPreviewInput, mode: 'import' | 'authoring'): Promise<SkillInstallPreview> {
    this.#requireSpace(input.spaceId)
    for (const [id, preview] of this.#previews) {
      if (Date.now() - preview.createdAt > 30 * 60 * 1000)
        await this.discard(id)
    }
    if (this.#previews.size >= 8)
      throw new SkillError('SKILL_BUSY')
    const catalog = await this.#list(input.spaceId)
    if (input.updateId && catalog.skills.find(skill => skill.id === input.updateId)?.managedBy === 'plugin')
      throw new SkillError('SKILL_READ_ONLY')
    const records = this.#options.repository.list()
    const updating = input.updateId ? this.#record(input.updateId) : undefined
    if (updating && (updating.managedBy !== 'user' || updating.spaceId !== input.spaceId))
      throw new SkillError('SKILL_READ_ONLY')
    await mkdir(join(this.#options.paths.root, 'skill-imports'), { recursive: true, mode: 0o700 })
    const id = randomUUID()
    const directory = join(await this.#importRoot(), id)
    this.#preparing.add(id)
    let created = false
    try {
      await mkdir(directory, { mode: 0o700 })
      created = true
      const prepared = await prepareSkillSource(input.source, directory)
      const diagnostics: Array<{ code: 'SKILL_INVALID', message: string, path: string }> = []
      const paths = mode === 'authoring'
        ? [join(prepared.root, 'SKILL.md')]
        : await discoverSkillFiles(prepared.root, false, path => diagnostics.push({ code: 'SKILL_INVALID', message: 'Skill source is outside the selected folder or cannot be read.', path }))
      const candidates: ImportPreview['candidates'] = new Map()
      const items: Array<SkillInstallPreview['candidates'][number]> = []
      let totalBytes = 0
      let totalFiles = 0
      for (const path of paths) {
        try {
          const loaded = await readSkill(path, prepared.root)
          if (mode === 'authoring') {
            const issues = validateSkillForAuthoring(loaded)
            if (issues.length) {
              diagnostics.push(...issues.map(message => ({ code: 'SKILL_INVALID' as const, message, path })))
              continue
            }
          }
          if (!loaded.hasDeclaredName || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(loaded.name) || loaded.name.length > 64 || loaded.description.length > 1024)
            throw new SkillError('SKILL_INVALID')
          if (updating && loaded.name !== updating.name)
            continue
          totalBytes += [...loaded.files.values()].reduce((sum, file) => sum + file.length, 0)
          totalFiles += loaded.files.size
          if (totalBytes > 64 * 1024 * 1024 || totalFiles > 5000 || items.length >= 100)
            throw new SkillError('SKILL_TOO_LARGE')
          const candidateId = randomUUID()
          const existing = records.find(record => record.spaceId === input.spaceId && record.name === loaded.name && record.managedBy === 'user')
          const reserved = input.spaceId === null && records.some(record => record.managedBy === 'application' && record.name === loaded.name)
          const sourcePath = relative(prepared.root, dirname(path)).split('\\').join('/')
          candidates.set(candidateId, { loaded, sourcePath, existing, existingRevision: catalog.skills.find(skill => skill.id === existing?.id)?.revision })
          items.push({
            id: candidateId,
            name: loaded.name,
            description: loaded.description,
            revision: loaded.revision,
            bytes: [...loaded.files.values()].reduce((total, file) => total + file.length, 0),
            fileCount: loaded.files.size,
            replacesId: existing?.id ?? null,
            blocked: reserved,
          })
        }
        catch (error) {
          if (error instanceof SkillError && error.code === 'SKILL_TOO_LARGE')
            throw error
          diagnostics.push({ code: 'SKILL_INVALID', message: 'Skill metadata or bundled resources are invalid.', path })
        }
      }
      const checkedItems = items.map(item => ({ ...item, blocked: item.blocked || items.filter(other => other.name === item.name).length > 1 }))
      const result = copyEventSnapshot({ id, spaceId: input.spaceId, updateId: updating?.id ?? null, source: prepared.source, candidates: checkedItems, diagnostics })
      if (this.#disposed)
        throw new SkillError('SKILL_CHANGED')
      this.#requireSpace(input.spaceId)
      this.#previews.set(id, { directory, candidates, result, createdAt: Date.now() })
      return result
    }
    catch (error) {
      if (created)
        await rm(directory, { recursive: true, force: true }).catch(() => this.#options.onCleanupFailure?.())
      if (error instanceof SkillError)
        throw error
      throw new SkillError('SKILL_SOURCE_UNAVAILABLE', { cause: error })
    }
    finally {
      this.#preparing.delete(id)
    }
  }

  install(input: { previewId: string, candidateIds: readonly string[] }) {
    input = copyEventSnapshot(input)
    return this.#mutate(async () => {
      const preview = this.#previews.get(input.previewId)
      if (!preview || Date.now() - preview.createdAt > 30 * 60 * 1000)
        throw new SkillError('SKILL_PREVIEW_EXPIRED')
      const scope = preview.result.spaceId
      this.#requireSpace(scope)
      const current = await this.#list(scope)
      const records = this.#options.repository.list()
      const selected = [...new Set(input.candidateIds)].map((id) => {
        const item = preview.result.candidates.find(candidate => candidate.id === id)
        const candidate = preview.candidates.get(id)
        if (!item || item.blocked || !candidate)
          throw new SkillError('SKILL_INVALID')
        const existing = records.find(record => record.managedBy === 'user' && record.name === item.name && record.spaceId === scope)
        if (scope === null && records.some(record => record.managedBy === 'application' && record.name === item.name))
          throw new SkillError('SKILL_NAME_COLLISION')
        if (existing?.id !== candidate.existing?.id || existing?.revision !== candidate.existing?.revision
          || current.skills.find(skill => skill.id === existing?.id)?.revision !== candidate.existingRevision) {
          throw new SkillError('SKILL_CHANGED')
        }
        return candidate
      })
      if (!selected.length)
        throw new SkillError('SKILL_INVALID')
      if (selected.some(candidate => candidate.existing))
        this.#assertIdle(scope)
      const published: { path: string, spaceId: string | null, installationId: string }[] = []
      const next: SkillInstallation[] = []
      try {
        for (const candidate of selected) {
          const id = candidate.existing?.id ?? randomUUID()
          const root = join(this.#options.paths.skillsDirectory(scope), id, randomUUID(), candidate.loaded.name)
          published.push({ path: dirname(root), spaceId: scope, installationId: id })
          this.#options.repository.scheduleCleanup(scope, id, dirname(root))
          this.#cleanupChanged({ path: dirname(root), spaceId: scope, installationId: id }, 'pending')
          await writeSkillFiles(root, candidate.loaded.files, candidate.loaded.modes)
          const source: SkillOrigin = preview.result.source.kind === 'github'
            ? { ...preview.result.source, subdirectory: [preview.result.source.subdirectory, candidate.sourcePath].filter(Boolean).join('/') }
            : preview.result.source.kind === 'directory'
              ? { kind: 'directory', location: join(preview.result.source.location, candidate.sourcePath) }
              : { ...preview.result.source }
          const now = new Date().toISOString()
          next.push({
            id,
            name: candidate.loaded.name,
            description: candidate.loaded.description,
            enabled: candidate.existing?.enabled ?? true,
            spaceId: scope,
            managedBy: 'user',
            path: join(root, 'SKILL.md'),
            origin: source,
            revision: candidate.loaded.revision,
            createdAt: candidate.existing?.createdAt ?? now,
            updatedAt: now,
          })
        }
        if (selected.some(candidate => candidate.existing))
          this.#assertIdle(scope)
        this.#options.repository.saveAll(next)
      }
      catch (error) {
        await Promise.all(published.map(async (item) => {
          try {
            await rm(item.path, { recursive: true, force: true })
            this.#options.repository.completeCleanup(item.path)
            this.#cleanupChanged(item, 'completed')
          }
          catch {
            this.#cleanupChanged(item, 'failed')
          }
        }))
        if (error instanceof SkillError)
          throw error
        throw new SkillError('SKILL_INSTALL_FAILED', { cause: error })
      }
      this.#installationCommitted(scope, 'installed', next.map(record => record.id))
      for (const record of next)
        this.#cleanupChanged({ path: dirname(dirname(record.path)), spaceId: scope, installationId: record.id }, 'cancelled')
      await this.#cleanup()
      await this.discard(input.previewId).catch(() => {})
      return this.#list(scope, true)
    })
  }

  async discard(id: string) {
    const preview = this.#previews.get(id)
    this.#previews.delete(id)
    if (preview)
      await rm(preview.directory, { recursive: true, force: true })
  }

  async whenIdle(): Promise<void> {
    let mutation: Promise<unknown>
    do {
      mutation = this.#mutation
      await Promise.allSettled([mutation, ...this.#operations, ...this.#resolutions.values()])
    } while (mutation !== this.#mutation || this.#operations.size || this.#resolutions.size)
  }

  async quiesce(): Promise<void> {
    this.#quiescing = true
    clearTimeout(this.#refreshTimer)
    this.#sources.stopWatching()
    await this.whenIdle()
  }

  async dispose() {
    await this.quiesce()
    this.#disposed = true
    this.#globalGeneration = ++this.#generation
    this.#resolved.clear()
    this.#sources.dispose()
    this.#plugins.dispose()
    this.#packages.clear()
    await Promise.all([...this.#previews.keys()].map(id => this.discard(id).catch(() => this.#options.onCleanupFailure?.())))
    this.#events.dispose()
  }

  async #resolve(spaceId: string | null, lightweight = false, expected?: SkillTarget, reuseLinuxCatalog = false): Promise<ResolvedCatalog> {
    if (this.#disposed)
      throw new SkillError('SKILL_CHANGED')
    const space = this.#requireSpace(spaceId)
    const linux = linuxWorkspaceOf(space)
    const scope = skillScopeKey(space)
    if (expected !== undefined && (!sameLinuxWorkspace(linux, expected ?? undefined)
      || (expected?.cwd && expected.cwd !== space?.primaryDirectory?.canonicalRoot)
      || (expected?.scopeKey && expected.scopeKey !== scope))) {
      throw new SkillError('SKILL_CHANGED')
    }
    await this.#plugins.refresh()
    if (skillScopeKey(this.#requireSpace(spaceId)) !== scope)
      throw new SkillError('SKILL_CHANGED')
    const cacheId = this.#resolutionCacheId(spaceId, lightweight)
    const state = this.#resolutionKey(spaceId, lightweight)
    const generation = this.#currentGeneration(spaceId)
    const key = JSON.stringify([state, generation])
    const cached = linux && !reuseLinuxCatalog ? undefined : this.#resolved.get(cacheId)
    if (cached?.key === key && this.#sources.isCurrent(cached.result.sources)) {
      if (this.#resolutionKey(spaceId, lightweight) !== state)
        throw new SkillError('SKILL_CHANGED')
      if (!this.#disposed && this.#currentGeneration(spaceId) === generation)
        return cached.result
    }
    if (this.#currentGeneration(spaceId) !== generation)
      return this.#resolve(spaceId, lightweight, expected)
    const pending = this.#resolutions.get(key)
    if (pending)
      return pending
    const resolving = this.#resolveCatalog(spaceId, lightweight).then((result) => {
      if (this.#disposed)
        throw new SkillError('SKILL_CHANGED')
      if (skillScopeKey(this.#requireSpace(spaceId)) !== scope)
        throw new SkillError('SKILL_CHANGED')
      if (this.#currentGeneration(spaceId) !== generation)
        return this.#resolve(spaceId, lightweight, expected)
      if (this.#resolutionKey(spaceId, lightweight) !== state)
        throw new SkillError('SKILL_CHANGED')
      const accepted = copyEventSnapshot(result)
      if (lightweight && !result.projectError)
        this.#resolved.set(cacheId, { key, result: accepted })
      else if (result.projectError)
        this.#resolved.delete(cacheId)
      this.#acceptCatalog(spaceId, lightweight, scope, accepted)
      return accepted
    }).finally(() => {
      if (this.#resolutions.get(key) === resolving)
        this.#resolutions.delete(key)
    })
    this.#resolutions.set(key, resolving)
    return resolving
  }

  #resolutionCacheId(spaceId: string | null, lightweight: boolean) {
    return JSON.stringify([spaceId, lightweight])
  }

  #invalidateResolutions(spaceId: string | null, all = false) {
    if (all) {
      this.#globalGeneration = ++this.#generation
      this.#resolved.clear()
      return
    }
    this.#scopeGenerations.set(spaceId, ++this.#generation)
    this.#resolved.delete(this.#resolutionCacheId(spaceId, false))
    this.#resolved.delete(this.#resolutionCacheId(spaceId, true))
  }

  #currentGeneration(spaceId: string | null): number {
    return Math.max(this.#globalGeneration, this.#scopeGenerations.get(spaceId) ?? 0)
  }

  #sourceChanged() {
    if (this.#quiescing || this.#disposed)
      return
    this.#invalidateResolutions(null, true)
    clearTimeout(this.#refreshTimer)
    this.#refreshTimer = setTimeout(() => {
      this.#refreshTimer = undefined
      for (const scope of this.#resources.keys()) {
        if (!scope || !linuxWorkspaceOf(this.#options.spaces.findById(scope)))
          void this.#track(() => this.#resolve(scope, true)).catch(() => {})
      }
    }, 30)
    this.#refreshTimer.unref()
  }

  #resolutionKey(spaceId: string | null, lightweight: boolean) {
    const space = this.#requireSpace(spaceId)
    return JSON.stringify([spaceId, skillScopeKey(space), this.#options.repository.listForSpace(spaceId), this.#options.repository.hasActiveRuns(null), spaceId && this.#options.repository.hasActiveRuns(spaceId), lightweight, this.#plugins.revision])
  }

  async #resolveCatalog(spaceId: string | null, lightweight = false) {
    const space = this.#requireSpace(spaceId)
    const diagnostics: Array<{ code: 'SKILL_INVALID' | 'SKILL_NAME_COLLISION' | 'SKILL_PATH_OUTSIDE_SOURCE' | 'SKILL_SOURCE_UNREADABLE', message: string, path?: string }> = []
    const candidates: Candidate[] = []
    const sourceVersions: SkillSourceVersion[] = []
    const linux = !!linuxWorkspaceOf(space)
    const legacyRoot = join(this.#options.agentDirectory, 'skills')
    if (!linux)
      await mkdir(legacyRoot, { recursive: true, mode: 0o700 })
    const sources = [
      ...(this.#options.builtinSkillsDirectories ?? []).map(root => ({ root, allowedRoot: root, kind: 'application' as const })),
      ...linux ? [] : [{ root: legacyRoot, allowedRoot: this.#options.agentDirectory, kind: 'external' as const }],
      ...(!linux && space?.primaryDirectory?.resourcesTrustedAt
        ? ['.agents', '.pi'].map(name => ({ root: join(space.primaryDirectory!.canonicalRoot, name, 'skills'), allowedRoot: space.primaryDirectory!.canonicalRoot, kind: 'directory' as const }))
        : []),
    ]
    const discovered = new Map<string, SkillMetadata>()
    const discoveredRoots = new Map<string, string>()
    const readInstallations = () => lightweight ? this.#options.repository.listForSpace(spaceId) : this.#options.repository.list()
    const existingRecords = new Map(readInstallations().map(record => [record.id, record]))
    for (const source of sources) {
      try {
        const snapshot = lightweight ? await this.#sources.load({ ...source, allowLooseFiles: source.kind !== 'application' }) : null
        if (snapshot) {
          sourceVersions.push({ key: snapshot.key, generation: snapshot.generation })
          diagnostics.push(...snapshot.diagnostics)
        }
        const root = snapshot?.root ?? await requireSkillPath(source.allowedRoot, source.root)
        const entries = snapshot?.files ?? (await discoverSkillFiles(root, source.kind !== 'application', path => diagnostics.push({ code: 'SKILL_PATH_OUTSIDE_SOURCE', message: 'Skill source is outside the allowed folder or cannot be read.', path }))).map(path => ({ path, skill: null }))
        for (const { path, skill } of entries) {
          try {
            const loaded = lightweight ? skill : await this.#packages.load(path, root)
            if (!loaded || (linux && (loaded.path !== path || root !== source.root)))
              throw new SkillError('SKILL_INVALID')
            const discoveredId = skillIdentity(source.kind === 'application' ? `application:${loaded.name}` : `${source.kind}:${path}`)
            const installation = source.kind === 'external'
              ? [...existingRecords.values()].find(record => record.managedBy === source.kind && record.spaceId === null && record.path === loaded.path)
              : undefined
            const id = installation?.id ?? discoveredId
            if (source.kind === 'directory') {
              candidates.push(directoryCandidate(id, spaceId, path, loaded.name, loaded, root))
            }
            else {
              const existing = existingRecords.get(id)
              if (!existing && [...existingRecords.values()].some(record => record.name === loaded.name && record.managedBy === source.kind && record.spaceId === null))
                continue
              const now = new Date().toISOString()
              if (!lightweight && (!existing || existing.path !== loaded.path || existing.revision !== loaded.revision)) {
                this.#options.repository.save({
                  id,
                  name: loaded.name,
                  description: loaded.description,
                  path: loaded.path,
                  spaceId: null,
                  managedBy: source.kind,
                  enabled: existing?.enabled ?? true,
                  origin: { kind: source.kind === 'application' ? 'application' : 'directory', location: root },
                  revision: loaded.revision,
                  createdAt: existing?.createdAt ?? now,
                  updatedAt: now,
                })
                this.#installationCommitted(null, 'discovered', [id])
              }
              discovered.set(id, loaded)
              discoveredRoots.set(id, root)
              if (lightweight && !existing) {
                candidates.push({
                  allowedRoot: root,
                  loaded,
                  priority: source.kind === 'application' ? 3 : 4,
                  referenceRevision: loaded.referenceRevision,
                  entry: {
                    id,
                    name: loaded.name,
                    description: loaded.description,
                    source: 'global',
                    spaceId: null,
                    managedBy: source.kind,
                    enabled: true,
                    status: loaded.manualOnly ? 'manual_only' : 'available',
                    shadowedBy: null,
                    revision: loaded.revision,
                    referenceRevision: loaded.referenceRevision,
                    filePath: loaded.path,
                    origin: { kind: source.kind === 'application' ? 'application' : 'directory', location: root },
                    canRemove: false,
                    canUpdate: false,
                    busy: false,
                  },
                })
              }
            }
          }
          catch {
            diagnostics.push({ code: 'SKILL_INVALID', message: 'Skill metadata or bundled resources are invalid.', path })
            if (source.kind === 'directory') {
              const name = basename(path) === 'SKILL.md' ? basename(dirname(path)) : basename(path, '.md')
              candidates.push(directoryCandidate(skillIdentity(`directory:${path}`), spaceId, path, name, null, root))
            }
          }
        }
      }
      catch (error) {
        if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')
          continue
        diagnostics.push({ code: error instanceof SkillError ? 'SKILL_PATH_OUTSIDE_SOURCE' : 'SKILL_SOURCE_UNREADABLE', message: 'A skill source could not be read within its allowed directory.', path: source.root })
      }
    }
    const project = linuxSkillSource(space, this.#options.files)
    let projectError: SkillError['code'] | undefined
    if (project) {
      const documents = await project.discover().catch((error: unknown) => {
        if (!(error instanceof SkillError))
          throw error
        projectError = error.code
        diagnostics.push({ code: 'SKILL_SOURCE_UNREADABLE', message: 'The Linux project skill directory could not be fully inspected.' })
        return []
      })
      for (const { id, loaded, path } of documents) {
        if (!loaded)
          diagnostics.push({ code: 'SKILL_INVALID', message: 'The Linux skill document could not be read.', path })
        const name = loaded?.name ?? (posix.basename(path) === 'SKILL.md' ? posix.basename(posix.dirname(path)) : posix.basename(path, '.md'))
        candidates.push(directoryCandidate(id, spaceId, path, name, loaded, null))
      }
    }
    const records = readInstallations().filter(record => (!record.spaceId || record.spaceId === spaceId) && !(linux && record.managedBy === 'external'))
    const installedDocuments = new Map<string, SkillMetadata | null>()
    if (lightweight) {
      for (const scope of new Set(records.filter(record => record.managedBy === 'user').map(record => record.spaceId))) {
        const snapshot = await this.#sources.load({ root: this.#options.paths.skillsDirectory(scope), allowedRoot: this.#options.paths.root, files: records.filter(record => record.managedBy === 'user' && record.spaceId === scope).map(record => record.path).sort() })
        sourceVersions.push({ key: snapshot.key, generation: snapshot.generation })
        for (const item of snapshot.files)
          installedDocuments.set(item.path, item.skill)
      }
    }
    for (const record of records) {
      let loaded = discovered.get(record.id) ?? null
      let allowedRoot = discoveredRoots.get(record.id) ?? null
      if (record.managedBy === 'user') {
        try {
          allowedRoot = this.#options.paths.skillsDirectory(record.spaceId)
          if (lightweight) {
            loaded = installedDocuments.get(record.path) ?? null
          }
          else {
            await requireSkillPath(this.#options.paths.root, record.path)
            loaded = await this.#packages.load(record.path, allowedRoot)
          }
          if (loaded?.name !== record.name)
            loaded = null
        }
        catch {
          loaded = null
          allowedRoot = null
        }
      }
      candidates.push({
        allowedRoot,
        loaded,
        priority: record.spaceId ? 2 : record.managedBy === 'external' ? 4 : 3,
        referenceRevision: loaded?.referenceRevision ?? record.revision,
        entry: {
          id: record.id,
          name: record.name,
          description: loaded?.description ?? record.description,
          referenceRevision: loaded?.referenceRevision ?? record.revision,
          source: record.spaceId ? 'space' : 'global',
          spaceId: record.spaceId,
          managedBy: record.managedBy,
          enabled: record.enabled,
          revision: loaded?.revision ?? record.revision,
          filePath: record.managedBy === 'application' && loaded ? loaded.path : record.path,
          origin: record.managedBy === 'application' && allowedRoot ? { kind: 'application', location: allowedRoot } : record.origin,
          shadowedBy: null,
          status: !record.enabled ? 'disabled' : !loaded ? 'invalid' : loaded.manualOnly ? 'manual_only' : 'available',
          canRemove: record.managedBy === 'user' && record.spaceId === spaceId,
          canUpdate: record.managedBy === 'user' && record.spaceId === spaceId,
          busy: this.#options.repository.hasActiveRuns(record.spaceId),
        },
      })
    }
    for (const entry of this.#plugins.entries()) {
      const { descriptor, contribution } = entry
      const id = skillIdentity(`plugin:${contribution.id}`)
      const path = join(descriptor.root, contribution.path)
      const fallbackName = basename(dirname(path))
      let loaded: SkillMetadata | null = null
      let allowedRoot: string | null = null
      try {
        const verified = await this.#plugins.verify(entry, lightweight)
        allowedRoot = verified.root
        loaded = lightweight ? await this.#packages.loadMetadata(verified.filePath, allowedRoot) : await this.#packages.load(verified.filePath, allowedRoot)
        if (loaded.referenceRevision !== descriptor.hashes[contribution.path] || loaded.name !== basename(allowedRoot) || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(loaded.name) || loaded.name.length > 64)
          throw new SkillError('SKILL_INVALID')
      }
      catch {
        loaded = null
        allowedRoot = null
        diagnostics.push({ code: 'SKILL_INVALID', message: 'The plugin skill does not match its installed package.', path })
      }
      const name = loaded?.name ?? fallbackName
      const revision = pluginSkillReferenceRevision(descriptor.revision, loaded?.referenceRevision ?? 'invalid')
      candidates.push({
        allowedRoot,
        pluginRoot: descriptor.root,
        loaded,
        priority: 3,
        referenceRevision: revision,
        entry: {
          id,
          name,
          invocationName: `${extensionCommandNamespace(descriptor.extensionId)}:${name}`,
          description: loaded?.description ?? '',
          source: 'global',
          spaceId: null,
          managedBy: 'plugin',
          plugin: { extensionId: descriptor.extensionId, extensionName: descriptor.extensionName, contributionId: contribution.id, revision: descriptor.revision },
          enabled: descriptor.enabled,
          status: !descriptor.enabled ? 'disabled' : !loaded ? 'invalid' : loaded.manualOnly ? 'manual_only' : 'available',
          shadowedBy: null,
          revision: loaded?.revision ?? 'invalid',
          referenceRevision: revision,
          filePath: path,
          origin: null,
          canRemove: false,
          canUpdate: false,
          busy: false,
        },
      })
    }
    await this.#plugins.refresh()
    const winners = new Map<string, string>()
    for (const candidate of candidates.sort((a, b) => a.priority - b.priority || a.entry.filePath.localeCompare(b.entry.filePath))) {
      const winner = winners.get(skillInvocationName(candidate.entry))
      if (candidate.entry.plugin && (!linux || !winner))
        continue
      if (winner) {
        candidate.entry = { ...candidate.entry, status: 'shadowed', shadowedBy: winner }
        diagnostics.push({ code: 'SKILL_NAME_COLLISION', message: 'A higher-priority skill with the same name takes precedence.', path: candidate.entry.filePath })
      }
      else { winners.set(candidate.entry.name, candidate.entry.id) }
    }
    const installations = new Map(readInstallations().map(record => [record.id, record]))
    for (const candidate of candidates) {
      if (linux && candidate.entry.managedBy !== 'directory' && isSkillAvailable(candidate.entry)) {
        try {
          await assertDesktopSkillEntry(candidate.entry, candidate.allowedRoot)
          assertDesktopSkillText(`${skillInvocationName(candidate.entry)}\n${candidate.entry.description}`, this.#privateRoots(candidate))
        }
        catch {
          candidate.unavailableOnLinux = true
          candidate.entry = { ...candidate.entry, status: 'invalid' }
          diagnostics.push({ code: 'SKILL_SOURCE_UNREADABLE', message: 'This desktop Skill cannot be safely read from a Linux session.' })
        }
      }
      const { entry } = candidate
      const installation = installations.get(entry.id)
      const managementRevision = createHash('sha256').update(JSON.stringify([entry.id, entry.filePath, candidate.referenceRevision, installation?.revision ?? null])).digest('hex')
      candidate.entry = { ...entry, managementRevision }
    }
    const skills = [...candidates].sort((a, b) => a.entry.name.localeCompare(b.entry.name) || a.priority - b.priority || a.entry.id.localeCompare(b.entry.id)).map(candidate => candidate.entry)
    const revision = createHash('sha256').update(JSON.stringify(skills.map(({ id, revision, managementRevision, status, enabled }) => ({ id, revision, managementRevision, status, enabled })))).digest('hex')
    const catalog = { skills, diagnostics, revision }
    return { candidates, catalog, sources: sourceVersions, linux, projectError }
  }

  async #currentSkill(spaceId: string | null, id: string, revision: string, action: 'enable' | 'remove') {
    this.#invalidateResolutions(spaceId)
    const { candidates } = await this.#resolve(spaceId, true)
    const candidate = candidates.find(item => item.entry.id === id)
    if (!candidate)
      throw new SkillError('SKILL_NOT_FOUND')
    const { entry: skill } = candidate
    if (skill.managedBy === 'directory' || skill.managedBy === 'plugin' || skill.spaceId !== spaceId || (action === 'remove' && !skill.canRemove))
      throw new SkillError('SKILL_READ_ONLY')
    if (candidate.loaded && candidate.allowedRoot) {
      const state = this.#resolutionKey(spaceId, true)
      if (await realpath(candidate.allowedRoot) !== candidate.allowedRoot)
        throw new SkillError('SKILL_CHANGED')
      const document = await this.#packages.loadMetadata(skill.filePath, candidate.allowedRoot)
      if (document.path !== candidate.loaded.path || document.referenceRevision !== candidate.referenceRevision || this.#resolutionKey(spaceId, true) !== state) {
        this.#sources.clear()
        this.#invalidateResolutions(null, true)
        throw new SkillError('SKILL_CHANGED')
      }
    }
    const record = this.#options.repository.findById(id)
    const matchesManagement = revision === skill.managementRevision
    let loaded: ResolvedSkill | null = null
    if ((!matchesManagement || !record) && candidate.loaded && candidate.allowedRoot) {
      const state = this.#resolutionKey(spaceId, true)
      loaded = await this.#packages.load(skill.filePath, candidate.allowedRoot)
      if (loaded.referenceRevision !== candidate.referenceRevision || this.#resolutionKey(spaceId, true) !== state)
        throw new SkillError('SKILL_CHANGED')
    }
    if (!matchesManagement && revision !== (loaded?.revision ?? skill.revision))
      throw new SkillError('SKILL_CHANGED')
    if (!record) {
      if (!loaded || !skill.origin || skill.managedBy === 'user')
        throw new SkillError('SKILL_NOT_FOUND')
      const now = new Date().toISOString()
      this.#options.repository.save({
        id,
        name: loaded.name,
        description: loaded.description,
        path: loaded.path,
        spaceId: null,
        managedBy: skill.managedBy,
        enabled: skill.enabled,
        origin: skill.origin,
        revision: loaded.revision,
        createdAt: now,
        updatedAt: now,
      })
      this.#installationCommitted(null, 'discovered', [id])
    }
    return skill
  }

  #requireSpace(spaceId: string | null) {
    const space = spaceId ? this.#options.spaces.findById(spaceId) : null
    if (spaceId && (!space || space.revokedAt))
      throw new SkillError('SKILL_NOT_FOUND')
    return space
  }

  #record(id: string) {
    const record = this.#options.repository.findById(id)
    if (!record)
      throw new SkillError('SKILL_NOT_FOUND')
    return record
  }

  #assertIdle(spaceId: string | null) {
    if (this.#options.repository.hasActiveRuns(spaceId))
      throw new SkillError('SKILL_BUSY')
  }

  async #cleanup() {
    const { repository, paths } = this.#options
    for (const item of repository.pendingCleanup()) {
      this.#cleanupChanged(item, 'pending')
      const root = join(paths.skillsDirectory(item.spaceId), item.installationId)
      if (dirname(item.path) !== root || repository.isRevisionDirectoryInUse(item.path))
        continue
      try {
        await requireSkillPath(this.#options.paths.root, item.path)
        await rm(item.path, { recursive: true, force: true })
        repository.completeCleanup(item.path)
        this.#cleanupChanged(item, 'completed')
      }
      catch (error) {
        if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
          repository.completeCleanup(item.path)
          this.#cleanupChanged(item, 'completed')
        }
        else {
          this.#cleanupChanged(item, 'failed')
        }
      }
    }
  }

  #track<T>(action: () => Promise<T>): Promise<T> {
    if (this.#disposed)
      return Promise.reject(new SkillError('SKILL_CHANGED'))
    const pending = action().finally(() => this.#operations.delete(pending))
    this.#operations.add(pending)
    return pending
  }

  #mutate<T>(action: () => Promise<T>): Promise<T> {
    if (this.#quiescing)
      return Promise.reject(new SkillError('SKILL_CHANGED'))
    const pending = this.#mutation.then(() => {
      if (this.#disposed)
        throw new SkillError('SKILL_CHANGED')
      return action()
    })
    this.#mutation = pending.catch(() => {})
    return pending
  }

  #installationCommitted(spaceId: string | null, reason: Extract<SkillEvent, { type: 'installation' }>['reason'], installationIds: readonly string[]): void {
    this.#invalidateResolutions(spaceId, spaceId === null)
    this.#events.fire(this.#event(spaceId, { type: 'installation', reason, installationIds, operationId: randomUUID() }))
  }

  #cleanupChanged(item: { path: string, spaceId: string | null, installationId: string }, status: Extract<SkillEvent, { type: 'cleanup' }>['status']): void {
    if (this.#cleanupStates.get(item.path) === status)
      return
    this.#cleanupStates.set(item.path, status)
    this.#events.fire(this.#event(item.spaceId, { type: 'cleanup', status, installationId: item.installationId, ...(status === 'failed' ? { error: 'SKILL_CLEANUP_FAILED' as const } : {}) }))
  }

  #acceptCatalog(spaceId: string | null, lightweight: boolean, scopeKey: string, result: ResolvedCatalog): void {
    const cacheId = this.#resolutionCacheId(spaceId, lightweight)
    const fingerprint = JSON.stringify(result.catalog)
    const events: SkillEvent[] = []
    this.#inspector.remember(spaceId, scopeKey, result.catalog)
    if (this.#accepted.get(cacheId) !== fingerprint) {
      this.#accepted.set(cacheId, fingerprint)
      events.push(this.#event(spaceId, { type: 'catalog', mode: lightweight ? 'discovery' : 'management', catalogRevision: result.catalog.revision, skillIds: result.catalog.skills.map(skill => skill.id) }))
    }
    if (lightweight) {
      const resolution = this.#sessionResolution(result)
      const previous = this.#resources.get(spaceId)
      this.#resources.set(spaceId, resolution)
      if (previous?.revision !== resolution.revision)
        events.push(this.#event(spaceId, { type: 'resources', resourceRevision: resolution.revision, previousRevision: previous?.revision ?? null, skillIds: resolution.skills.map(skill => skill.id) }))
    }
    this.#events.fireBatch(events)
  }

  #sessionResolution({ catalog, candidates, linux, projectError }: ResolvedCatalog): BuddySkillResolution {
    const effective = candidates.filter(candidate => isSkillAvailable(candidate.entry))
    const discoverable = linux ? effective.filter(candidate => candidate.entry.managedBy === 'directory') : effective
    const revision = createHash('sha256').update(projectError ?? '').update(JSON.stringify(effective.map(candidate => ({
      id: candidate.entry.id,
      revision: candidate.referenceRevision,
      status: candidate.entry.status,
      enabled: candidate.entry.enabled,
      filePath: candidate.entry.filePath,
      managementRevision: linux && candidate.entry.managedBy !== 'directory' ? candidate.entry.managementRevision : undefined,
    })))).digest('hex')
    return copyEventSnapshot({
      diagnostics: linux ? catalog.diagnostics.map(({ code, message }) => ({ code, message })) : catalog.diagnostics,
      paths: discoverable.map(candidate => candidate.entry.filePath),
      readRoots: linux ? [] : [...new Set(effective.map(candidate => dirname(candidate.entry.filePath)))],
      references: effective.map(candidate => reference(candidate.entry, candidate.referenceRevision)),
      revision,
      skills: discoverable.map(candidate => candidate.entry).sort((a, b) => a.name.localeCompare(b.name)),
    })
  }

  #event(spaceId: string | null, detail: SkillEventDetails): SkillEvent {
    return copyEventSnapshot({ ...detail, sourceId: this.sourceId, sequence: ++this.#sequence, generation: this.#currentGeneration(spaceId), spaceId })
  }
}

function directoryCandidate(id: string, spaceId: string | null, path: string, name: string, loaded: SkillMetadata | null, allowedRoot: string | null): Candidate {
  const referenceRevision = loaded?.referenceRevision ?? 'invalid'
  return {
    allowedRoot,
    loaded,
    priority: 1,
    referenceRevision,
    entry: {
      id,
      name,
      description: loaded?.description ?? '',
      source: 'directory',
      spaceId,
      managedBy: 'directory',
      enabled: true,
      status: !loaded ? 'invalid' : loaded.manualOnly ? 'manual_only' : 'available',
      shadowedBy: null,
      revision: loaded?.revision ?? 'invalid',
      referenceRevision,
      filePath: path,
      origin: null,
      canRemove: false,
      canUpdate: false,
      busy: false,
    },
  }
}

function reference(
  skill: LocalSkill,
  revision = skill.referenceRevision ?? skill.revision,
  packageRevision?: string,
): SkillReference {
  return { id: skill.id, name: skillInvocationName(skill), revision, ...(packageRevision ? { packageRevision } : {}) }
}

function escapeSkillAttribute(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

export function hasFrozenSkillPrompt(prompt: string, skill: BuddyMaterializedSkill): boolean {
  if (prompt.includes(formatBuddySkillPrompt(skill)))
    return true
  return skill.filePath === null && prompt.includes([
    `<skill name="${escapeSkillAttribute(skill.name)}">`,
    'These are instructions only. No Skill directory or supporting files are available on the Linux target.',
    '',
    skill.body,
    '</skill>',
  ].join('\n'))
}

export function formatBuddySkillPrompt(skill: BuddyMaterializedSkill): string {
  const name = escapeSkillAttribute(skill.name)
  if (skill.filePath === null) {
    return [
      `<skill name="${name}" id="${escapeSkillAttribute(skill.reference.id)}">`,
      'Desktop Core instructions only. This package is not on the Linux target. If available, use lexora_skill_read with this skillId for relative references. Do not copy, upload, run scripts or reinterpret desktop commands on Linux without separate user authorization.',
      '',
      skill.body,
      '</skill>',
    ].join('\n')
  }
  return [`<skill name="${name}" location="${escapeSkillAttribute(skill.filePath)}">`, `References are relative to ${skill.baseDirectory}.`, '', skill.body, '</skill>'].join('\n')
}

export function registerSkillCatalogRpc(rpc: RuntimeRequestRegistrar, service: SkillService): () => void {
  const stops = [
    registerRuntimeRequest(rpc, skillsRpc.list, input => service.list(input.spaceId, input.metadataOnly, input.forceReload)),
    registerRuntimeRequest(rpc, skillsRpc.get, input => service.get(input.spaceId, input.id)),
    registerRuntimeRequest(rpc, skillsRpc.listFiles, input => service.listFiles(input)),
    registerRuntimeRequest(rpc, skillsRpc.readFile, input => service.readFile(input)),
    registerRuntimeRequest(rpc, skillsRpc.resolveImage, input => service.resolveImage(input)),
    registerRuntimeRequest(rpc, skillsRpc.locateFile, input => service.locateFile(input)),
  ]
  return () => stops.forEach(stop => stop())
}

export function registerSkillServiceRpc(rpc: RuntimeRequestRegistrar, service: SkillService): () => void {
  const stops = [
    registerRuntimeRequest(rpc, skillsRpc.preview, input => service.preview(input)),
    registerRuntimeRequest(rpc, skillsRpc.install, input => service.install(input)),
    registerRuntimeRequest(rpc, skillsRpc.discard, async (input) => {
      await service.discard(input.previewId)
      return { ok: true as const }
    }),
    registerRuntimeRequest(rpc, skillsRpc.setEnabled, input => service.setEnabled(input)),
    registerRuntimeRequest(rpc, skillsRpc.remove, input => service.remove(input)),
  ]
  return () => stops.forEach(stop => stop())
}
