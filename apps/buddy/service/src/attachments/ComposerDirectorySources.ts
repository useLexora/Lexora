import type { BuddyComposerDirectory, BuddyComposerSource, BuddyComposerSourceList, BuddyComposerSourceListResponse, BuddyComposerSourceOption } from '../../../shared/conversation/composerResource'
import type { DirectoryGrant } from '../directories/resolveGrantedPath'
import type { SpaceRecord } from '../storage/spaceRepository'
import type { ComposerResourceServiceOptions, ComposerSourceScope } from './ComposerResourceService'
import { realpath } from 'node:fs/promises'
import { basename, isAbsolute, posix, relative } from 'node:path'
import { containsCanonicalPath } from '../../../platform/filesystem/filePaths'
import { inferFileMimeType } from '../../../shared/files/fileMimeTypes'
import { linuxWorkspaceOf } from '../../../shared/spaces/linuxWorkspace'
import { DirectorySearchIndex } from '../directories/DirectorySearchIndex'
import { parseDirectorySearch, searchDirectoryEntries } from '../directories/searchDirectoryEntries'
import { requireActiveSpace } from '../spaces/requireActiveSpace'
import { describeLocalResource, inspectLocalResource } from './localResource'

interface SourceRoot extends DirectoryGrant {
  revision?: number
  owned: boolean
  source: (path: string) => BuddyComposerSource
}

type DirectoryOptions = Pick<ComposerResourceServiceOptions, 'spaces' | 'paths' | 'conversationGrants' | 'linuxFiles'>

export class ComposerDirectorySources {
  readonly #index = new DirectorySearchIndex()
  private readonly options: DirectoryOptions

  constructor(options: DirectoryOptions) {
    this.options = options
  }

  dispose() {
    this.#index.dispose()
  }

  async list(scope: ComposerSourceScope, input: BuddyComposerSourceList, signal: AbortSignal): Promise<BuddyComposerSourceListResponse> {
    const { draftId, query, deepSearch = false, continuation, entryKind } = input
    const space = scope.spaceId ? requireActiveSpace(this.options.spaces?.findById(scope.spaceId) ?? null) : null
    if (space && linuxWorkspaceOf(space))
      return this.#listLinux(space, query, deepSearch, entryKind)
    const ownedPath = space
      ? this.options.paths.spaceWorkspace(space.id)
      : scope.conversationId
        ? this.options.paths.conversationWorkspace(scope.conversationId)
        : this.options.paths.draftAttachments(draftId)
    const owned: SourceRoot = { root: ownedPath, canonicalRoot: ownedPath, grantId: space?.id ?? scope.conversationId ?? draftId, kind: 'workspace', owned: true, source: localPath => ({ localPath }) }
    const roots: SourceRoot[] = space
      ? [space.primaryDirectory, ...space.additionalDirectories].filter(directory => directory && !directory.revokedAt).map((directory) => {
          const binding = directory!
          return { root: binding.root, canonicalRoot: binding.canonicalRoot, grantId: binding.id, revision: binding.revision, kind: binding.id === space.primaryDirectory?.id ? 'workspace' : 'granted', owned: false, source: path => ({ bindingId: binding.id, bindingRevision: binding.revision, relativePath: relative(binding.canonicalRoot, path) || '.', spaceId: space.id }) }
        })
      : (scope.conversationId ? this.options.conversationGrants?.listActive(scope.conversationId) ?? [] : []).map(directory => ({ root: directory.root, canonicalRoot: directory.canonicalRoot, grantId: directory.id, kind: 'granted', owned: false, source: localPath => ({ localPath }) }))
    const boundDirectory = roots.find(root => root.kind === 'workspace')
    const primary = boundDirectory ?? owned
    if (!roots.includes(primary))
      roots.unshift(primary)
    if (primary !== owned)
      roots.push(owned)
    const parsed = parseDirectorySearch(query, primary.canonicalRoot)
    const directoryRequested = Boolean(boundDirectory) || query !== parsed.term
    const selected = [...roots].sort((left, right) => right.canonicalRoot.length - left.canonicalRoot.length).find(root => containsCanonicalPath(root.canonicalRoot, parsed.path))
    const directory: BuddyComposerDirectory = { workingDirectory: boundDirectory?.canonicalRoot, path: parsed.path, query: parsed.term, status: 'ready', hasMore: false }
    const files: BuddyComposerSourceOption[] = []
    if (directoryRequested) {
      try {
        if (!selected)
          throw new Error('Directory is not authorized')
        if (selected.owned) {
          const canonicalRoot = await realpath(selected.root)
          selected.canonicalRoot = canonicalRoot
        }
        const isCurrent = () => {
          if (signal.aborted)
            return false
          if (selected.owned)
            return true
          if (space) {
            const current = requireActiveSpace(this.options.spaces?.findById(space.id) ?? null)
            return !linuxWorkspaceOf(current) && [current.primaryDirectory, ...current.additionalDirectories].some(binding => binding && !binding.revokedAt && binding.id === selected.grantId && binding.revision === selected.revision && binding.canonicalRoot === selected.canonicalRoot)
          }
          return Boolean(scope.conversationId && this.options.conversationGrants?.listActive(scope.conversationId).some(grant => grant.id === selected.grantId && grant.canonicalRoot === selected.canonicalRoot))
        }
        const result = await searchDirectoryEntries(selected, parsed.path, parsed.term, deepSearch, { index: this.#index, revision: selected.revision, isCurrent, continuation, entryKind, signal })
        signal.throwIfAborted()
        const candidates = await Promise.all(result.entries.map(async (entry): Promise<BuddyComposerSourceOption | null> => {
          try {
            if (await realpath(entry.path) !== entry.path)
              return null
            const metadata = describeLocalResource(entry.path, entry.kind, entry.sizeBytes)
            return { ...metadata, label: metadata.name, description: null, category: directory.workingDirectory && containsCanonicalPath(directory.workingDirectory, metadata.path) ? 'space' : 'external', source: selected.source(metadata.path) }
          }
          catch { return null }
        }))
        if (await realpath(selected.root) !== selected.canonicalRoot || await realpath(parsed.path) !== result.canonicalPath || !isCurrent())
          throw new Error('Directory is not authorized')
        directory.scan = result.scan
        directory.path = result.canonicalPath
        directory.hasMore = result.hasMore
        files.push(...candidates.filter((entry): entry is BuddyComposerSourceOption => entry !== null))
      }
      catch (error) {
        directory.status = selected?.owned && parsed.path === selected.root && error instanceof Error && 'code' in error && error.code === 'ENOENT' ? 'missing' : 'unavailable'
      }
    }
    signal.throwIfAborted()
    if (entryKind !== 'file' && !isAbsolute(query) && parsed.path === primary.canonicalRoot) {
      const others = await Promise.all(roots.filter(root => root !== primary && !root.owned).map(async (root): Promise<BuddyComposerSourceOption | null> => {
        try {
          if (await realpath(root.root) !== root.canonicalRoot || (query && !basename(root.root).toLocaleLowerCase().includes(query.toLocaleLowerCase())))
            return null
          const metadata = await inspectLocalResource(root.canonicalRoot)
          return metadata.path === root.canonicalRoot && metadata.kind === 'directory' ? { ...metadata, label: metadata.name, description: null, category: 'external', source: root.source(metadata.path) } : null
        }
        catch { return null }
      }))
      files.push(...others.filter((entry): entry is BuddyComposerSourceOption => entry !== null))
    }
    return { directory: directoryRequested ? directory : undefined, files }
  }

  async #listLinux(space: SpaceRecord, query: string, deepSearch: boolean, entryKind?: BuddyComposerSourceList['entryKind']): Promise<BuddyComposerSourceListResponse> {
    const workingDirectory = space.primaryDirectory?.canonicalRoot
    const result = await this.options.linuxFiles?.search(space, query, deepSearch, entryKind).catch(() => null)
    if (!result)
      return { directory: { workingDirectory, path: workingDirectory ?? '', query, status: 'unavailable', hasMore: false }, files: [] }
    const files = result.entries.map(({ name, path, kind, directoryId, relativePath }): BuddyComposerSourceOption => ({
      category: directoryId === space.primaryDirectory?.id ? 'space' : 'external',
      description: null,
      kind,
      label: name,
      mimeType: kind === 'directory' ? 'inode/directory' : inferFileMimeType(name),
      name,
      path,
      sizeBytes: kind === 'directory' ? 0 : null,
      source: { spaceId: space.id, bindingId: directoryId, bindingRevision: result.revision, relativePath },
    }))
    if (entryKind !== 'file' && result.path === workingDirectory && !posix.isAbsolute(query)) {
      for (const binding of space.additionalDirectories) {
        const name = posix.basename(binding.canonicalRoot)
        if (binding.revokedAt || !name.toLowerCase().includes(result.term.toLowerCase()))
          continue
        files.unshift({
          category: 'external',
          description: null,
          kind: 'directory',
          label: name,
          mimeType: 'inode/directory',
          name,
          path: binding.canonicalRoot,
          sizeBytes: 0,
          source: { spaceId: space.id, bindingId: binding.id, bindingRevision: binding.revision, relativePath: '.' },
        })
      }
    }
    return { directory: { workingDirectory, path: result.path, query: result.term, status: 'ready', hasMore: result.hasMore || files.length > 64 }, files }
  }
}
