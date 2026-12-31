import type { ExtensionFileOpeningSource } from '../../shared/extensions/extensionApi'
import type { ExtensionManifest } from '../../shared/extensions/extensionManifest'
import type { ExtensionConfiguration, ExtensionConfigurationSnapshot } from '../../shared/extensions/extensionSettings'
import type { FileOpeningChoice, FileOpeningReviewChoice, FileOpeningSnapshot } from '../../shared/files/fileOpening'
import type { JsonValue } from '../../shared/workbench/workbenchState'
import type { ExtensionCompiler } from './compileExtensionSource'
import type { ExtensionPackageProcessor, ExtensionPackageRequests, ReviewedExtensionPackage } from './extensionPackageProcessing'
import type { ExtensionPackage, extensionIndexSchema as indexSchema, InstalledExtension, ReviewedFileOpening, extensionSourceSchema as sourceSchema, storedPackageSchema, storedRecordSchema } from './extensionState'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, realpath, rename, rm } from 'node:fs/promises'
import { basename, dirname, join, relative } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { gt, satisfies } from 'semver'
import { z } from 'zod'
import { extensionFileOpeningSourceSchema, extensionResourceSchema } from '../../shared/extensions/extensionApi'
import { ExtensionCompatibilityError, extensionCompatibilityIssue } from '../../shared/extensions/extensionCompatibility'
import { extensionFileHandlerBindings, extensionFileOpeningProviders } from '../../shared/extensions/extensionFileOpening'
import { addedExtensionPermissions, extensionIdSchema, extensionMetadataSchema } from '../../shared/extensions/extensionManifest'
import { EXTENSION_REVIEW_BYTES_LIMIT, extensionFilesSize } from '../../shared/extensions/extensionPackageBudget'
import { extensionConfigurationSchema, resolveExtensionConfiguration } from '../../shared/extensions/extensionSettings'
import { supervisedInferencePlatforms } from '../../shared/extensions/inferencePlatform'
import { builtinFileOpeningProviders, fileOpeningChoiceSchema, fileOpeningExtension, resolveFileOpening } from '../../shared/files/fileOpening'
import { spaceFileTargetSchema } from '../../shared/spaces/spaceFileApi'
import { readExtensionJson, verifiedExtensionAsset, writeExtensionJson } from './extensionFiles'
import { extensionIconUrl } from './extensionIcon'
import { ExtensionInferenceResources } from './ExtensionInferenceResources'
import { processExtensionPackage } from './extensionPackageProcessing'
import { ExtensionResourceStore } from './ExtensionResourceStore'
import { persistInstalledPackage, readInstalledPackage, storedIndexSchema } from './extensionState'

const grantSchema = z.union([
  z.object({ resource: extensionResourceSchema, target: spaceFileTargetSchema }).strict().transform(value => ({ resource: value.resource, source: { kind: 'space' as const, target: value.target } })),
  z.object({ resource: extensionResourceSchema, source: extensionFileOpeningSourceSchema }).strict(),
])
export type { ExtensionPackage, InstalledExtension } from './extensionState'
export interface ExtensionCandidate { token: string, package: ExtensionPackage, files: Map<string, Uint8Array>, development: boolean, expires: number, fileAssociations: ReviewedFileOpening[], currentRevision: string | null, dependencyRevisions: Record<string, string> }

export class ExtensionPackageStore {
  readonly root: string
  readonly appVersion: string
  readonly resources: ExtensionResourceStore
  readonly inference: ExtensionInferenceResources
  readonly #candidates = new Map<string, ExtensionCandidate>()
  readonly #icons = new Map<string, { revision: string, url: Promise<string | undefined> }>()
  #index: z.infer<typeof indexSchema> = { version: 1, installed: {}, fileOpeningDefaults: {}, fileOpeningRevisions: {} }
  readonly #unavailable = new Map<string, { record: z.infer<typeof storedRecordSchema>, error: ExtensionCompatibilityError }>()
  readonly #unavailablePending = new Map<string, { package: z.infer<typeof storedPackageSchema>, error: ExtensionCompatibilityError }>()
  #tail = Promise.resolve()
  readonly #dataWrites = new Map<string, Promise<unknown>>()
  readonly #prunedRegistry = new Map<string, string>()
  #loaded = false
  #reviewing = 0
  readonly processPackage: ExtensionPackageProcessor

  readonly #readLegacyGitExecutable?: () => Promise<string | undefined>

  constructor(root: string, appVersion: string, processPackage: ExtensionPackageProcessor = processExtensionPackage, readLegacyGitExecutable?: () => Promise<string | undefined>) {
    this.#readLegacyGitExecutable = readLegacyGitExecutable
    this.root = root
    this.appVersion = appVersion
    this.processPackage = processPackage
    this.resources = new ExtensionResourceStore(root)
    this.inference = new ExtensionInferenceResources(root)
  }

  async load(): Promise<void> {
    if (this.#loaded)
      return
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    try {
      const stored = storedIndexSchema.parse(await readExtensionJson(join(this.root, 'installed.json')))
      const installed: Record<string, InstalledExtension> = {}
      for (const [id, record] of Object.entries(stored.installed)) {
        const currentMetadata = extensionMetadataSchema.parse(record.current.manifest)
        const pendingMetadata = record.pending ? extensionMetadataSchema.parse(record.pending.manifest) : null
        if (currentMetadata.id !== id || (pendingMetadata && pendingMetadata.id !== id))
          throw new Error('EXTENSION_REGISTRY_UNREADABLE')
        const current = readInstalledPackage(record.current, currentMetadata)
        if (!current.success) {
          const issue = extensionCompatibilityIssue(currentMetadata, this.appVersion)
          if (!issue)
            throw current.error
          this.#unavailable.set(id, { record, error: new ExtensionCompatibilityError(currentMetadata, issue) })
          continue
        }
        const pending = record.pending ? readInstalledPackage(record.pending, pendingMetadata!) : null
        if (pending && !pending.success) {
          const issue = extensionCompatibilityIssue(pendingMetadata!, this.appVersion)
          if (!issue)
            throw pending.error
          this.#unavailablePending.set(id, { package: record.pending!, error: new ExtensionCompatibilityError(pendingMetadata!, issue) })
        }
        installed[id] = { ...record, current: current.data, pending: pending?.success ? pending.data : null }
      }
      this.#index = { ...stored, installed }
    }
    catch (error) {
      this.#unavailable.clear()
      this.#unavailablePending.clear()
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        throw new Error('EXTENSION_REGISTRY_UNREADABLE', { cause: error })
    }
    for (const [id, record] of Object.entries(this.#index.installed)) {
      if (record.current.manifest.id !== id || (record.pending && record.pending.manifest.id !== id))
        throw new Error('EXTENSION_REGISTRY_UNREADABLE')
    }
    this.#loaded = true
  }

  get installed(): Readonly<Record<string, InstalledExtension>> {
    return this.#index.installed
  }

  get unavailable() {
    return [
      ...[...this.#unavailable.values()].map(item => ({ ...item.error.review, pending: false })),
      ...[...this.#unavailablePending.values()].map(item => ({ ...item.error.review, pending: true })),
    ]
  }

  review(path: string, development = false, signal?: AbortSignal) {
    return this.#review({ kind: 'read', path, development, appVersion: this.appVersion }, development, null, signal)
  }

  reviewFiles(files: Map<string, Uint8Array>, development = false, source: z.infer<typeof sourceSchema> | null = null, signal?: AbortSignal) {
    return this.#review({ kind: 'inspect', files, appVersion: this.appVersion }, development, source, signal)
  }

  reviewArchive(bytes: Uint8Array, source: z.infer<typeof sourceSchema>, expected: ExtensionManifest, signal: AbortSignal) {
    return this.#review({ kind: 'unpack', bytes, appVersion: this.appVersion }, false, source, signal, expected)
  }

  async #review(request: ExtensionPackageRequests['read' | 'inspect' | 'unpack'], development: boolean, source: z.infer<typeof sourceSchema> | null, signal?: AbortSignal, expected?: ExtensionManifest) {
    await this.load()
    signal?.throwIfAborted()
    for (const [token, item] of this.#candidates) {
      if (item.expires < Date.now())
        this.#candidates.delete(token)
    }
    if (this.#candidates.size + this.#reviewing >= 4)
      throw new Error('EXTENSION_REVIEW_LIMIT')
    if ('files' in request)
      this.#checkReviewBytes(request.files)
    this.#reviewing++
    try {
      const inspected = await this.processPackage(request, signal)
      signal?.throwIfAborted()
      if (expected && (inspected.manifest.id !== expected.id || inspected.manifest.version !== expected.version || (!source?.mismatch && !isDeepStrictEqual(inspected.manifest, expected))))
        throw new Error('EXTENSION_CATALOG_MANIFEST_MISMATCH')
      return this.#acceptReview(inspected, development, source)
    }
    finally {
      this.#reviewing--
    }
  }

  #acceptReview({ files, manifest, hashes, revision, iconUrl }: ReviewedExtensionPackage, development: boolean, source: z.infer<typeof sourceSchema> | null) {
    this.#checkReviewBytes(files)
    const current = this.installed[manifest.id]
    const unavailable = this.#unavailable.get(manifest.id) ?? this.#unavailablePending.get(manifest.id)
    if (unavailable)
      throw unavailable.error
    if (current && !development && !gt(manifest.version, current.current.manifest.version))
      throw new Error('EXTENSION_VERSION_NOT_NEWER')
    const dependencyRevisions = serviceDependencyRevisions(this.installed, { manifest, hashes, revision, source })
    const token = randomUUID()
    const snapshot = this.fileOpeners()
    const fileAssociations: FileOpeningReviewChoice[] = manifest.contributes.fileHandlers.flatMap(provider => provider.extensions.flatMap(extension => extensionFileHandlerBindings(provider).map(({ location, requestDefault }) => {
      const resolved = resolveFileOpening(snapshot, `file${extension}`, location)
      const currentProviderId = resolved.preferredId ?? resolved.provider?.id ?? null
      return { extension, location, providerId: provider.id, title: provider.title, currentProviderId, requestDefault }
    })))
    this.#candidates.set(token, { token, currentRevision: current?.current.revision ?? null, dependencyRevisions, files: new Map(files), development, expires: Date.now() + 600000, package: { manifest, hashes, revision, source }, fileAssociations: fileAssociations.map(({ extension, location, providerId }) => ({ choice: { extension, location, providerId }, revision: this.#index.fileOpeningRevisions[extension]?.[location] ?? 0 })) })
    const addedPermissions = addedExtensionPermissions(current?.current.manifest.permissions, manifest.permissions)
    if (manifest.executionScope === 'service' && current?.current.manifest.executionScope !== 'service')
      addedPermissions.push('executionScope:service')
    const previousSupervisedPlatforms = supervisedInferencePlatforms(current?.current.manifest.contributes.inference)
    if (supervisedInferencePlatforms(manifest.contributes.inference).some(platform => !previousSupervisedPlatforms.includes(platform)) && !addedPermissions.includes('inference'))
      addedPermissions.push('inference')
    return { token, manifest, iconUrl, sha256: revision, development, currentVersion: current?.current.manifest.version ?? null, previousExecutionScope: current?.current.manifest.executionScope ?? null, ...(current?.current.manifest.contributes.messageChannels && { replacesMessageChannels: true }), addedPermissions, fileAssociations }
  }

  #checkReviewBytes(files: ReadonlyMap<string, Uint8Array>, replaced?: string): void {
    let bytes = extensionFilesSize(files)
    for (const [token, candidate] of this.#candidates) {
      if (token !== replaced)
        bytes += extensionFilesSize(candidate.files)
    }
    if (bytes > EXTENSION_REVIEW_BYTES_LIMIT)
      throw new Error('EXTENSION_REVIEW_BYTES_LIMIT')
  }

  cancelReview(token: string): void {
    this.#candidates.delete(token)
  }

  #candidate(token: string, acceptUnverified: boolean): ExtensionCandidate {
    const candidate = this.#candidates.get(token)
    if (!candidate || candidate.expires < Date.now())
      throw new Error('EXTENSION_REVIEW_EXPIRED')
    if (candidate.package.source?.mismatch && !acceptUnverified)
      throw new Error('EXTENSION_UNVERIFIED_CONFIRMATION_REQUIRED')
    return candidate
  }

  async prepare(token: string, compile: ExtensionCompiler | undefined, signal: AbortSignal, report: (message: string) => void, acceptUnverified = false): Promise<boolean> {
    const candidate = this.#candidate(token, acceptUnverified)
    signal.throwIfAborted()
    if (candidate.package.manifest.format !== 'source')
      return false
    if (!compile)
      throw new Error('EXTENSION_COMPILER_UNAVAILABLE')
    await this.processPackage({ kind: 'verify', files: candidate.files, hashes: candidate.package.hashes }, signal)
    const compiled = await compile(candidate.files, candidate.package.manifest, signal, report)
    signal.throwIfAborted()
    const { files, manifest, hashes, revision } = await this.processPackage({ kind: 'inspect', files: compiled, appVersion: this.appVersion }, signal)
    signal.throwIfAborted()
    const original = candidate.package.manifest
    const expected = { ...original, format: 'compiled', ...(original.entry ? { entry: original.entry.replace(/\.(?:ts|mts)$/, '.js') } : {}), contributes: { ...original.contributes, views: original.contributes.views.map(view => ({ ...view, entry: view.entry.replace(/\.(?:ts|mts)$/, '.js') })) } }
    if (!isDeepStrictEqual(manifest, expected))
      throw new Error('EXTENSION_COMPILE_OUTPUT_INVALID')
    if (this.#candidates.get(token) !== candidate)
      throw new Error('EXTENSION_INSTALL_CANCELLED')
    this.#checkReviewBytes(files, token)
    this.#candidates.set(token, { ...candidate, files: new Map(files), package: { manifest, hashes, revision, source: candidate.package.source } })
    return true
  }

  async install(token: string, signal?: AbortSignal, choices: FileOpeningChoice[] = [], acceptUnverified = false, beforeChannelInstall?: (id: string) => Promise<void>): Promise<string> {
    const candidate = this.#candidate(token, acceptUnverified)
    this.#candidates.delete(token)
    const { package: pkg } = candidate
    const selected = new Set<string>()
    const reviewed = choices.map((raw) => {
      const choice = fileOpeningChoiceSchema.parse(raw)
      const key = `${choice.extension}/${choice.location}`
      const match = candidate.fileAssociations.find(item => item.choice.extension === choice.extension && item.choice.location === choice.location && item.choice.providerId === choice.providerId)
      if (!match || selected.has(key))
        throw new Error('EXTENSION_FILE_ASSOCIATION_DENIED')
      selected.add(key)
      return match
    })
    signal?.throwIfAborted()
    if (pkg.manifest.format !== 'compiled')
      throw new Error('EXTENSION_COMPILATION_REQUIRED')
    const current = this.installed[pkg.manifest.id]
    if (current && !candidate.development && !gt(pkg.manifest.version, current.current.manifest.version))
      throw new Error('EXTENSION_VERSION_NOT_NEWER')
    this.#assertReviewedDependencies(candidate, this.installed)
    if (!current && pkg.manifest.contributes.messageChannels) {
      if (!beforeChannelInstall)
        throw new Error('EXTENSION_MESSAGE_CHANNEL_REVOCATION_UNAVAILABLE')
      await beforeChannelInstall(pkg.manifest.id)
      signal?.throwIfAborted()
    }
    const parent = join(this.root, 'packages', pkg.manifest.id)
    const target = this.packageRoot(pkg)
    const temporary = join(parent, `.install-${randomUUID()}`)
    let created = false
    let committed = false
    await mkdir(temporary, { recursive: true, mode: 0o700 })
    try {
      const executables = pkg.manifest.contributes.mcpConnectors.flatMap(connector => connector.transport === 'stdio' ? Object.values(connector.executables) : [])
      await this.processPackage({ kind: 'stage', files: candidate.files, hashes: pkg.hashes, directory: temporary, executables }, signal)
      signal?.throwIfAborted()
      try {
        await rename(temporary, target)
        created = true
      }
      catch (error) {
        await this.processPackage({ kind: 'existing', directory: target, package: pkg }, signal).catch((verificationError) => {
          if ((verificationError as NodeJS.ErrnoException).code === 'ENOENT')
            throw error
          throw verificationError
        })
      }
      await this.#update((index) => {
        signal?.throwIfAborted()
        this.#assertReviewedDependencies(candidate, index.installed)
        const old = index.installed[pkg.manifest.id]
        if (old && !candidate.development && !gt(pkg.manifest.version, old.current.manifest.version))
          throw new Error('EXTENSION_VERSION_NOT_NEWER')
        index.installed[pkg.manifest.id] = old
          ? { ...old, pending: pkg, pendingFileOpeners: reviewed, development: candidate.development }
          : { current: pkg, pending: null, pendingFileOpeners: [], enabled: true, development: candidate.development }
        if (!old)
          this.#applyFileOpeners(index, reviewed)
      }, () => signal?.throwIfAborted())
      committed = true
      return pkg.manifest.id
    }
    finally {
      await rm(temporary, { recursive: true, force: true })
      if (created && !committed)
        await rm(target, { recursive: true, force: true })
    }
  }

  #assertReviewedDependencies(candidate: ExtensionCandidate, installed: Readonly<Record<string, InstalledExtension>>): void {
    if ((installed[candidate.package.manifest.id]?.current.revision ?? null) !== candidate.currentRevision
      || !isDeepStrictEqual(serviceDependencyRevisions(installed, candidate.package), candidate.dependencyRevisions)) {
      throw new Error('EXTENSION_REVIEW_CHANGED')
    }
  }

  fileOpeners(): FileOpeningSnapshot {
    const providers = [...builtinFileOpeningProviders]
    for (const [id, record] of Object.entries(this.installed)) {
      let available = !extensionCompatibilityIssue(record.current.manifest, this.appVersion)
      try {
        for (const dependency of extensionActivationOrder(this.installed, id)) {
          if (extensionCompatibilityIssue(this.installed[dependency]!.current.manifest, this.appVersion))
            available = false
        }
      }
      catch { available = false }
      providers.push(...extensionFileOpeningProviders(record.current.manifest, available))
    }
    return structuredClone({ providers, defaults: this.#index.fileOpeningDefaults })
  }

  async setFileOpener(raw: FileOpeningChoice): Promise<void> {
    const choice = fileOpeningChoiceSchema.parse(raw)
    await this.#update((index) => {
      const providers = this.fileOpeners().providers
      if (choice.providerId !== null && (!providers.some(provider => provider.extensions.includes(choice.extension)) || !providers.some(provider => provider.id === choice.providerId && provider.available && provider.locations.includes(choice.location) && fileOpeningExtension(choice.extension, [provider]) !== null)))
        throw new Error('EXTENSION_FILE_ASSOCIATION_DENIED')
      this.#writeFileOpener(index, choice)
    })
  }

  #writeFileOpener(index: z.infer<typeof indexSchema>, choice: FileOpeningChoice): void {
    const defaults = index.fileOpeningDefaults[choice.extension] ??= {}
    if (choice.providerId === null)
      delete defaults[choice.location]
    else
      defaults[choice.location] = choice.providerId
    if (!Object.keys(defaults).length)
      delete index.fileOpeningDefaults[choice.extension]
    const revisions = index.fileOpeningRevisions[choice.extension] ??= {}
    revisions[choice.location] = (revisions[choice.location] ?? 0) + 1
  }

  #applyFileOpeners(index: z.infer<typeof indexSchema>, choices: ReviewedFileOpening[]): void {
    for (const { choice, revision } of choices) {
      if ((index.fileOpeningRevisions[choice.extension]?.[choice.location] ?? 0) === revision)
        this.#writeFileOpener(index, choice)
    }
  }

  async enable(id: string, enabled: boolean): Promise<void> {
    await this.#update((index) => {
      const record = index.installed[id]
      if (!record)
        throw new Error('EXTENSION_NOT_INSTALLED')
      record.enabled = enabled
      if (enabled && record.current.manifest.executionScope === 'service')
        extensionActivationOrder(index.installed, id)
    })
  }

  async promote(id: string): Promise<void> {
    const pending = this.#unavailablePending.get(id)
    if (pending)
      throw pending.error
    await this.#update(async (index) => {
      const record = index.installed[id]
      if (!record)
        throw new Error('EXTENSION_NOT_INSTALLED')
      if (record.pending) {
        const issue = extensionCompatibilityIssue(record.pending.manifest, this.appVersion)
        if (issue)
          throw new ExtensionCompatibilityError(record.pending.manifest, issue)
        serviceDependencyRevisions(index.installed, record.pending)
        if ('retiredManifest' in record.current)
          await this.#migrateProgramSetting(record.pending.manifest)
        record.current = record.pending
        record.pending = null
        this.#applyFileOpeners(index, record.pendingFileOpeners)
        record.pendingFileOpeners = []
      }
    })
  }

  async #migrateProgramSetting(manifest: ExtensionManifest) {
    const { id } = manifest
    if (id !== 'lexora.git' || !manifest.contributes.settings.items.some(item => item.type === 'string' && item.program === 'git' && item.key === 'executable'))
      return
    await this.#writeData(id, async () => {
      const settings = await this.#storedConfiguration(id)
      if (Object.hasOwn(settings, 'executable'))
        return
      const executable = await this.#readLegacyGitExecutable?.()
      if (executable)
        await writeExtensionJson(join(this.root, 'data', id, 'configuration.json'), { ...settings, executable })
    })
  }

  async uninstall(id: string): Promise<void> {
    await this.#update((index) => {
      delete index.installed[id]
    })
    this.#icons.delete(id)
  }

  async removePackages(id: string): Promise<void> {
    if (this.installed[id]?.enabled)
      throw new Error('EXTENSION_STILL_ENABLED')
    await rm(join(this.root, 'packages', extensionIdSchema.parse(id)), { recursive: true, force: true })
  }

  async pruneUnusedPackages(): Promise<string[]> {
    const root = join(await realpath(dirname(this.root)), basename(this.root), 'packages')
    if (!await physicalDirectory(root))
      return []
    const removed: string[] = []
    for (const [id, record] of Object.entries(this.installed)) {
      const retained = [record.current.revision, record.pending?.revision, this.#unavailablePending.get(id)?.package.revision].filter((revision): revision is string => !!revision)
      const registry = retained.join(':')
      if (this.#prunedRegistry.get(id) === registry)
        continue
      const parent = join(root, id)
      if (!await physicalDirectory(parent) || (await Promise.all(retained.map(revision => physicalDirectory(join(parent, revision))))).some(info => !info))
        continue
      const entries = await readdir(parent, { withFileTypes: true }).catch(() => null)
      if (!entries)
        continue
      for (const entry of entries) {
        if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name) || retained.includes(entry.name))
          continue
        const path = join(parent, entry.name)
        const before = await physicalDirectory(path)
        if (!before || !(await lstat(join(path, 'extension.json')).catch(() => null))?.isFile())
          continue
        const pkg = await this.processPackage({ kind: 'read', path, development: true, appVersion: this.appVersion }).catch(() => null)
        if (pkg?.manifest.id !== id || pkg.revision !== entry.name)
          continue
        const after = await physicalDirectory(path)
        if (!after || before.dev !== after.dev || before.ino !== after.ino)
          continue
        if (await rm(path, { recursive: true }).then(() => true, () => false))
          removed.push(`${id}/${entry.name}`)
      }
      this.#prunedRegistry.set(id, registry)
    }
    return removed
  }

  async removeData(id: string): Promise<void> {
    const target = extensionIdSchema.parse(id)
    if (this.installed[target]?.enabled)
      throw new Error('EXTENSION_STILL_ENABLED')
    await this.#dataWrites.get(target)?.catch(() => {})
    await this.inference.clear(target)
    await rm(join(this.root, 'data', target), { recursive: true, force: true })
  }

  packageRoot(pkg: ExtensionPackage): string {
    return join(this.root, 'packages', pkg.manifest.id, pkg.revision)
  }

  async asset(pkg: ExtensionPackage, path: string): Promise<Uint8Array> {
    const hash = pkg.hashes[path]
    if (!hash)
      throw new Error('EXTENSION_ASSET_MISSING')
    return verifiedExtensionAsset(this.packageRoot(pkg), path, hash)
  }

  async icon(pkg: ExtensionPackage): Promise<string | undefined> {
    const path = pkg.manifest.icon
    if (!path)
      return undefined
    const cached = this.#icons.get(pkg.manifest.id)
    if (cached?.revision === pkg.revision)
      return cached.url
    const url = this.asset(pkg, path).then(bytes => extensionIconUrl(path, bytes)).catch(() => undefined)
    this.#icons.set(pkg.manifest.id, { revision: pkg.revision, url })
    return url
  }

  grant(id: string, target: z.infer<typeof spaceFileTargetSchema>, assertCurrent: () => void = () => {}) {
    return this.#writeData(id, async () => {
      assertCurrent()
      const resource = { id: randomUUID(), name: target.path.split('/').at(-1) ?? target.path }
      await writeExtensionJson(join(this.root, 'data', extensionIdSchema.parse(id), 'resources', `${resource.id}.json`), { resource, target }, assertCurrent)
      return resource
    })
  }

  revokeFileOpeningGrants(id: string): Promise<void> {
    return this.#writeData(id, () => rm(join(this.root, 'data', extensionIdSchema.parse(id), 'resources'), { recursive: true, force: true }))
  }

  grantFileOpening(id: string, source: ExtensionFileOpeningSource, name: string, assertCurrent: () => void) {
    if (source.kind === 'space')
      return this.grant(id, source.target, assertCurrent)
    return this.#writeData(id, async () => {
      assertCurrent()
      const resource = { id: randomUUID(), name }
      await writeExtensionJson(join(this.root, 'data', extensionIdSchema.parse(id), 'resources', `${resource.id}.json`), { resource, source }, assertCurrent)
      return resource
    })
  }

  async resolveGrant(id: string, resourceId: string) {
    const source = await this.resolveFileOpeningGrant(id, resourceId)
    if (source.kind !== 'space')
      throw new Error('EXTENSION_RESOURCE_DENIED')
    return source.target
  }

  async resolveFileOpeningGrant(id: string, resourceId: string): Promise<ExtensionFileOpeningSource> {
    const uuid = z.string().uuid().parse(resourceId)
    try {
      return grantSchema.parse(await readExtensionJson(join(this.root, 'data', extensionIdSchema.parse(id), 'resources', `${uuid}.json`))).source
    }
    catch {
      throw new Error('EXTENSION_RESOURCE_DENIED')
    }
  }

  async data(id: string): Promise<{ version: number, value: JsonValue }> {
    try {
      return z.object({ version: z.number().int().min(0), value: z.json() }).strict().parse(await readExtensionJson(join(this.root, 'data', extensionIdSchema.parse(id), 'state.json'), 1024 * 1024))
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        return { version: 0, value: {} }
      throw new Error('EXTENSION_DATA_UNREADABLE')
    }
  }

  async configuration(id: string): Promise<ExtensionConfiguration> {
    const snapshot = await this.configurationSnapshot(id)
    if (snapshot.invalidKeys.length)
      throw new Error('EXTENSION_CONFIGURATION_INVALID')
    return snapshot.values
  }

  async configurationSnapshot(id: string): Promise<ExtensionConfigurationSnapshot> {
    const manifest = this.installed[id]?.current.manifest
    if (!manifest)
      throw new Error('EXTENSION_NOT_INSTALLED')
    return resolveExtensionConfiguration(manifest.contributes.settings.items, await this.#storedConfiguration(id))
  }

  async saveConfiguration(id: string, value: ExtensionConfiguration): Promise<void> {
    await this.#writeData(id, async () => writeExtensionJson(join(this.root, 'data', extensionIdSchema.parse(id), 'configuration.json'), { ...await this.#storedConfiguration(id), ...value }))
  }

  async #storedConfiguration(id: string): Promise<ExtensionConfiguration> {
    try {
      return extensionConfigurationSchema.parse(await readExtensionJson(join(this.root, 'data', extensionIdSchema.parse(id), 'configuration.json')))
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        throw new Error('EXTENSION_CONFIGURATION_UNREADABLE')
      return {}
    }
  }

  async saveData(id: string, value: JsonValue, version: number, assertCurrent: () => void = () => {}): Promise<void> {
    if (Buffer.byteLength(JSON.stringify(value)) > 262144)
      throw new Error('EXTENSION_DATA_LIMIT')
    await this.#writeData(id, async () => {
      assertCurrent()
      await writeExtensionJson(join(this.root, 'data', extensionIdSchema.parse(id), 'state.previous.json'), await this.data(id), assertCurrent)
      await writeExtensionJson(join(this.root, 'data', extensionIdSchema.parse(id), 'state.json'), { version, value }, assertCurrent)
    })
  }

  async #writeData<T>(id: string, write: () => Promise<T>): Promise<T> {
    const operation = (this.#dataWrites.get(id) ?? Promise.resolve()).catch(() => {}).then(write)
    this.#dataWrites.set(id, operation)
    try {
      return await operation
    }
    finally {
      if (this.#dataWrites.get(id) === operation)
        this.#dataWrites.delete(id)
    }
  }

  #update(change: (index: z.infer<typeof indexSchema>) => void | Promise<void>, assertCurrent: () => void = () => {}): Promise<void> {
    const operation = this.#tail.catch(() => {}).then(async () => {
      if (!this.#loaded)
        throw new Error('EXTENSION_REGISTRY_UNREADABLE')
      const next = structuredClone(this.#index)
      await change(next)
      const stored = {
        ...next,
        version: 1,
        installed: {
          ...Object.fromEntries([...this.#unavailable].map(([id, item]) => [id, item.record])),
          ...Object.fromEntries(Object.entries(next.installed).map(([id, record]) => [id, {
            ...record,
            current: persistInstalledPackage(record.current),
            pending: this.#unavailablePending.get(id)?.package ?? (record.pending && persistInstalledPackage(record.pending)),
          }])),
        },
      }
      if (Buffer.byteLength(JSON.stringify(stored)) > 4 * 1024 * 1024)
        throw new Error('EXTENSION_REGISTRY_LIMIT')
      await writeExtensionJson(join(this.root, 'installed.json'), stored, assertCurrent)
      this.#index = next
      for (const id of this.#unavailablePending.keys()) {
        if (!next.installed[id])
          this.#unavailablePending.delete(id)
      }
    })
    this.#tail = operation
    return operation
  }
}

export function extensionActivationOrder(installed: Readonly<Record<string, InstalledExtension>>, id: string): string[] {
  const order: string[] = []
  const visiting = new Set<string>()
  const done = new Set<string>()
  function visit(next: string) {
    if (visiting.has(next))
      throw new Error('EXTENSION_DEPENDENCY_CYCLE')
    if (done.has(next))
      return
    const record = installed[next]
    if (!record?.enabled)
      throw new Error('EXTENSION_DEPENDENCY_UNAVAILABLE')
    visiting.add(next)
    for (const [dependency, range] of Object.entries(record.current.manifest.dependencies)) {
      if (!installed[dependency] || !satisfies(installed[dependency]!.current.manifest.version, range))
        throw new Error('EXTENSION_DEPENDENCY_VERSION')
      if (record.current.manifest.executionScope === 'service' && installed[dependency]!.current.manifest.executionScope !== 'service')
        throw new Error('EXTENSION_DEPENDENCY_EXECUTION_SCOPE')
      visit(dependency)
    }
    visiting.delete(next)
    done.add(next)
    order.push(next)
  }
  visit(id)
  return order
}

async function physicalDirectory(path: string) {
  const info = await lstat(path, { bigint: true }).catch(() => null)
  return info?.isDirectory() && info.ino !== 0n && await realpath(path).then(actual => !relative(path, actual), () => false) ? info : null
}

function serviceDependencyRevisions(installed: Readonly<Record<string, InstalledExtension>>, candidate: ExtensionPackage): Record<string, string> {
  const id = candidate.manifest.id
  const next = { ...installed, [id]: { current: candidate, pending: null, pendingFileOpeners: [], enabled: true, development: false } }
  const dependencies = new Map<string, string>()
  for (const [rootId, record] of Object.entries(next)) {
    if (!record.enabled || record.current.manifest.executionScope !== 'service')
      continue
    if (rootId !== id && !dependsOn(next, rootId, id))
      continue
    const closure = extensionActivationOrder(next, rootId)
    for (const dependency of closure) {
      if (dependency !== id)
        dependencies.set(dependency, next[dependency]!.current.revision)
    }
  }
  return Object.fromEntries([...dependencies].sort(([left], [right]) => left.localeCompare(right)))
}

function dependsOn(installed: Readonly<Record<string, InstalledExtension>>, root: string, target: string, seen = new Set<string>()): boolean {
  if (root === target)
    return true
  if (seen.has(root))
    return false
  seen.add(root)
  return Object.keys(installed[root]?.current.manifest.dependencies ?? {}).some(dependency => dependsOn(installed, dependency, target, seen))
}
