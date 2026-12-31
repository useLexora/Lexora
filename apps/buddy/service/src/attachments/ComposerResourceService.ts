import type { BuddyUserContentV1, BuddyUserMessageResourceSnapshot } from '../../../shared/conversation/buddyUserContent'
import type {
  BuddyArtifactSource,
  BuddyComposerResource,
  BuddyComposerResourceAccept,
  BuddyComposerResourceComplete,
  BuddyComposerResourceTarget,
  BuddyComposerSource,
  BuddyComposerSourceList,
  BuddyComposerSourceListResponse,
  BuddyComposerSourceOption,
  BuddyComposerSourceOrigin,
  BuddyComposerSourceSelect,
  BuddyComposerSourcesSelect,
  BuddyComposerSpaceFileSelect,
  BuddyLocalResourceOrigin,
  BuddyMessageInputSource,
  BuddyMessageResourceSource,
  BuddySpaceFileOrigin,
  BuddySpaceFileSource,
} from '../../../shared/conversation/composerResource'
import type { BuddyWorkspaceResource } from '../../../shared/conversation/localResource'
import type { SpaceFileTarget } from '../../../shared/spaces/spaceFileApi'
import type { ArtifactResource, ArtifactService } from '../artifacts/ArtifactService'
import type { ResolvedInteractiveModelSelection } from '../providers/resolveInteractiveModelSelection'
import type { SpaceFileService } from '../spaces/SpaceFileService'
import type { SpaceService } from '../spaces/SpaceService'
import type { AttachmentRecord } from '../storage/attachmentRepository'
import type { BuddyDataPaths } from '../storage/BuddyDataPaths'
import type { ComposerDraftRepository } from '../storage/composerDraftRepository'
import type { ComposerResourceRecord, ComposerResourceRepository } from '../storage/composerResourceRepository'
import type { ConversationDirectoryGrantRepository } from '../storage/conversationDirectoryGrantRepository'
import type { ConversationRepository } from '../storage/conversationRepository'
import type { ConversationTreeRepository } from '../storage/conversationTreeRepository'
import type { SpaceRepository } from '../storage/spaceRepository'
import type { AttachmentService, PreparedAttachmentUploads } from './AttachmentService'
import type { ComposerResourceChange, ComposerResourceChangeReason } from './composerResourceEvents'
import { createHash, randomUUID } from 'node:crypto'
import { dirname, isAbsolute, join, posix, relative } from 'node:path'
import { readBoundedFile } from '../../../platform/filesystem/boundedFile'
import { resolveFilePath } from '../../../platform/filesystem/resolveFilePath'
import { isAttachmentImageMimeType, isDocumentMimeType } from '../../../shared/conversation/attachmentFormats'
import { BUDDY_ATTACHMENT_COUNT_LIMIT, BUDDY_ATTACHMENT_TOTAL_BYTES_LIMIT, BUDDY_TEXT_ATTACHMENT_BYTES_LIMIT, getAttachmentKind, isTextAttachmentMimeType } from '../../../shared/conversation/attachmentPolicy'
import { getBuddyUserContentResourceIds, readBuddyUserMessageContent } from '../../../shared/conversation/buddyUserContent'
import { buddyComposerResourceAcceptSchema, buddyComposerSourceListSchema, buddyComposerSourceSelectSchema, buddyComposerSourcesSelectSchema, buddyComposerSpaceFileSelectSchema } from '../../../shared/conversation/composerResource'
import { buddyWorkspaceResourceSchema } from '../../../shared/conversation/localResource'
import { Emitter } from '../../../shared/events/Emitter'
import { copyEventSnapshot } from '../../../shared/events/eventSnapshot'
import { inferFileMimeType } from '../../../shared/files/fileMimeTypes'
import { AsyncOperationScope } from '../../../shared/lifecycle/AsyncOperationScope'
import { linuxWorkspaceOf, sameLinuxWorkspace } from '../../../shared/spaces/linuxWorkspace'
import { resolveArtifactFile } from '../artifacts/ArtifactFileAccess'
import { readDirectoryIdentity } from '../directories/directoryIdentity'
import { GrantedPathError, resolveGrantedPath } from '../directories/resolveGrantedPath'
import { createSensitivePathMatcher } from '../permissions/sensitivePaths'
import { BuddyServiceError } from '../rpc/runtimeRequest'
import { requireActiveSpace } from '../spaces/requireActiveSpace'
import { ComposerResourceConflictError } from '../storage/composerResourceRepository'
import { readTransactionFailure } from '../storage/transaction'
import { storedAttachmentMetadata } from './attachmentMetadata'
import { AttachmentError, DRAFT_ATTACHMENT_RETENTION_MS, normalizeAttachmentMetadata } from './AttachmentService'
import { ComposerDirectorySources } from './ComposerDirectorySources'
import { ComposerHistoryIndex, conversationComposerSources } from './conversationComposerSources'
import { bindDesktopReference, readDesktopRange, withDesktopFile } from './desktopReference'
import { inspectLocalResource } from './localResource'
import { validateResourceBytes } from './validateResourceBytes'
import { requireWorkspaceResource } from './workspaceResource'

export interface ComposerResourceServiceOptions {
  artifacts?: Pick<ArtifactService, 'listRecentArtifactLocations' | 'resolveConversationArtifactLocation'>
  attachments: Pick<AttachmentService, 'cleanupDrafts' | 'getInputMetadata' | 'listForMessages' | 'registerFiles' | 'prepareUploads' | 'release' | 'releaseDraft' | 'resolvePreview' | 'readText'>
  conversationGrants?: Pick<ConversationDirectoryGrantRepository, 'listActive'>
  conversations?: Pick<ConversationRepository, 'findById' | 'findMessageById' | 'hasBranch' | 'listResourceMessages' | 'resourceHistoryRevision'>
  drafts?: Pick<ComposerDraftRepository, 'findById'>
  linuxFiles?: {
    search: SpaceService['searchLinuxDirectory']
    inspect: SpaceFileService['inspectLinuxResource']
  }
  publications: Pick<ConversationTreeRepository, 'listPublishedArtifactIds'>
  paths: Pick<BuddyDataPaths, 'conversationWorkspace' | 'draftAttachments' | 'spaceWorkspace'>
  repository: ComposerResourceRepository
  spaces?: Pick<SpaceRepository, 'findById'>
}

export interface ComposerSourceScope {
  editMessageId?: string
  branchId: string | null
  conversationId: string | null
  spaceId: string | null
}

export interface PreparedComposerInput {
  readonly inputs: readonly BuddyUserMessageResourceSnapshot[]
  readonly unavailableDirectoryIds?: readonly string[]
  validate: () => void
  commit: () => Promise<void>
  rollback: () => Promise<void>
  retain: () => Promise<void>
}

export class ComposerResourceService {
  readonly #changes = new Emitter<ComposerResourceChange>(() => console.error('COMPOSER_RESOURCE_OBSERVER_FAILED'))
  readonly onDidChange = this.#changes.event
  readonly #operations = new AsyncOperationScope(() => new AttachmentError('RUNTIME_UNAVAILABLE'))
  #revision = 0
  #disposed = false
  readonly #attachments: ComposerResourceServiceOptions['attachments']
  readonly #artifacts: ComposerResourceServiceOptions['artifacts']
  readonly #conversations: ComposerResourceServiceOptions['conversations']
  readonly #drafts: ComposerResourceServiceOptions['drafts']
  readonly #publications: ComposerResourceServiceOptions['publications']
  readonly #repository: ComposerResourceRepository
  readonly #importing = new Set<string>()
  readonly #spaces: ComposerResourceServiceOptions['spaces']
  readonly #linuxFiles: ComposerResourceServiceOptions['linuxFiles']
  readonly #directories: ComposerDirectorySources
  readonly #history = new ComposerHistoryIndex()
  readonly #searches = new Map<string, AbortController>()
  readonly #sensitivePaths = createSensitivePathMatcher()

  constructor(options: ComposerResourceServiceOptions) {
    this.#attachments = options.attachments
    this.#artifacts = options.artifacts
    this.#conversations = options.conversations
    this.#drafts = options.drafts
    this.#publications = options.publications
    this.#repository = options.repository
    this.#spaces = options.spaces
    this.#linuxFiles = options.linuxFiles
    this.#directories = new ComposerDirectorySources(options)
  }

  accept(input: BuddyComposerResourceAccept): Promise<BuddyComposerResource[]> {
    return this.#operations.track(() => this.#accept(input))
  }

  #linuxDraft(draftId: string) {
    const scope = this.#drafts?.findById(draftId)?.scope
    if (!scope)
      return false
    const spaceId = 'spaceId' in scope ? scope.spaceId : 'conversationId' in scope ? this.#conversations?.findById(scope.conversationId)?.spaceId : null
    return Boolean(spaceId && linuxWorkspaceOf(this.#spaces?.findById(spaceId)))
  }

  async #accept(input: BuddyComposerResourceAccept): Promise<BuddyComposerResource[]> {
    const parsed = buddyComposerResourceAcceptSchema.parse(input)
    const linux = this.#linuxDraft(parsed.draftId)
    const incoming = await Promise.all(parsed.resources.map(async (resource) => {
      if (resource.storage !== 'reference')
        return { metadata: { ...resource, ...normalizeAttachmentMetadata(resource) } }
      const localReference = await inspectLocalResource(resource.sourcePath!)
      if (linux && localReference.kind !== 'file')
        throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
      return {
        metadata: { ...localReference, sourcePath: localReference.path, resourceId: resource.resourceId },
        source: linux ? await bindDesktopReference(localReference) : { localReference },
      }
    }))
    if (linux !== this.#linuxDraft(parsed.draftId))
      throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
    try {
      return this.#commit(parsed.draftId, 'import', () => this.#repository.acceptBatch(parsed.draftId, incoming, new Date().toISOString())).map(toPublicResource)
    }
    catch (error) {
      if (error instanceof ComposerResourceConflictError)
        throw new AttachmentError('VALIDATION_FAILED', { cause: error })
      throw error
    }
  }

  list(draftId: string): BuddyComposerResource[] {
    return this.#repository.listForDraft(draftId).map(toPublicResource)
  }

  async readText(target: BuddyComposerResourceTarget): Promise<string> {
    const resource = this.#requireOwned(target)
    const draft = this.#drafts?.findById(target.draftId)
    if (!draft || resource.state !== 'ready' || getAttachmentKind(resource.mimeType) !== 'text')
      throw new AttachmentError('ATTACHMENT_NOT_FOUND')
    const conversationId = 'conversationId' in draft.scope ? draft.scope.conversationId : null
    if (!resource.source && resource.attachmentId)
      return this.#attachments.readText(resource.attachmentId, target.draftId, conversationId)
    const source = resource.source
    if (!source || !('messageId' in source) || source.conversationId !== conversationId || !('branchId' in draft.scope) || source.branchId !== draft.scope.branchId)
      throw new AttachmentError('ATTACHMENT_NOT_FOUND')
    const attachment = this.#resolveMessageInput(source)
    return this.#attachments.readText(attachment.id, target.draftId, conversationId)
  }

  async resolvePreview(target: BuddyComposerResourceTarget): Promise<{ mimeType: string, path: string }> {
    const resource = this.#requireOwned(target)
    const draft = this.#drafts?.findById(target.draftId)
    if (!draft || resource.state !== 'ready' || !resource.source || !('localReference' in resource.source))
      throw new AttachmentError('ATTACHMENT_NOT_FOUND')
    const conversationId = 'conversationId' in draft.scope ? draft.scope.conversationId : null
    const scope = this.#resolveScope({
      draftId: target.draftId,
      branchId: 'branchId' in draft.scope ? draft.scope.branchId : null,
      conversationId,
      query: '',
      spaceId: 'spaceId' in draft.scope ? draft.scope.spaceId : conversationId ? this.#conversations?.findById(conversationId)?.spaceId ?? null : null,
    })
    const { input } = await this.#resolveLocalInput(resource, resource.source, scope, undefined, 0)
    if (input.attachmentId)
      return this.#attachments.resolvePreview(input.attachmentId)
    const reference = input.localReference!
    if (reference.kind !== 'file' || !['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/bmp'].includes(reference.mimeType) || reference.sizeBytes > 10 * 1024 * 1024)
      throw new AttachmentError('ATTACHMENT_UNSUPPORTED')
    return { mimeType: reference.mimeType, path: reference.path }
  }

  async selectSpaceFile(
    input: BuddyComposerSpaceFileSelect,
    referencedResourceIds: readonly string[] = [],
  ): Promise<BuddyComposerResource> {
    const parsed = buddyComposerSpaceFileSelectSchema.parse(input)
    return this.selectSource(parsed, referencedResourceIds)
  }

  async listSources(input: BuddyComposerSourceList, signal?: AbortSignal): Promise<BuddyComposerSourceListResponse> {
    const parsed = buddyComposerSourceListSchema.parse(input)
    const scope = this.#resolveScope(parsed)
    const { searchSession, section } = parsed
    const key = searchSession && `${searchSession}:${section ?? 'all'}`
    const controller = new AbortController()
    if (key) {
      this.#searches.get(key)?.abort()
      this.#searches.set(key, controller)
    }
    const current = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal
    try {
      current.throwIfAborted()
      const [directory, conversation] = await Promise.all([
        !section || section === 'directory' ? this.#directories.list(scope, parsed, current) : undefined,
        section === 'directory' ? [] : this.#listConversationSources(scope, parsed, current),
      ])
      if (current.aborted)
        return { files: [] }
      return { ...directory, files: [...directory?.files.slice(0, 64) ?? [], ...conversation] }
    }
    catch (error) {
      if (controller.signal.aborted)
        return { files: [] }
      throw error
    }
    finally {
      if (key && this.#searches.get(key) === controller)
        this.#searches.delete(key)
    }
  }

  selectSource(input: BuddyComposerSourceSelect, referencedResourceIds: readonly string[] = [], reason: ComposerResourceChangeReason = 'selection'): Promise<BuddyComposerResource> {
    const ownedIds = [...referencedResourceIds]
    return this.#operations.track(() => this.#selectSource(input, ownedIds, reason))
  }

  selectSources(input: BuddyComposerSourcesSelect, referencedResourceIds: readonly string[] = []): Promise<BuddyComposerResource[]> {
    const ownedIds = [...referencedResourceIds]
    return this.#operations.track(() => this.#selectSources(buddyComposerSourcesSelectSchema.parse(input), ownedIds, 'selection'))
  }

  async #selectSource(input: BuddyComposerSourceSelect, referencedResourceIds: readonly string[], reason: ComposerResourceChangeReason): Promise<BuddyComposerResource> {
    const { draftId, ...item } = buddyComposerSourceSelectSchema.parse(input)
    const selected = await this.#selectSources({ draftId, sources: [item] }, referencedResourceIds, reason)
    return selected[0]!
  }

  async #selectSources({ draftId, sources }: BuddyComposerSourcesSelect, referencedResourceIds: readonly string[], reason: ComposerResourceChangeReason) {
    if (sources.some(item => 'localPath' in item.source) && this.#linuxDraft(draftId))
      throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')

    const incoming = []
    for (let offset = 0; offset < sources.length; offset += 4) {
      const batch = await Promise.allSettled(sources.slice(offset, offset + 4).map(async ({ resourceId, source }) => {
        const resolved = await this.#resolveSource(source)
        return { metadata: { ...resolved.metadata, resourceId }, source: resolved.source }
      }))
      for (const item of batch) {
        if (item.status === 'rejected')
          throw item.reason
        incoming.push(item.value)
      }
    }
    if (incoming.some(({ source }) => 'localReference' in source && !source.desktopVersion) && this.#linuxDraft(draftId))
      throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
    for (const { source } of incoming) {
      if ('workspaceReference' in source) {
        const { target } = source.workspaceReference
        requireWorkspaceResource(this.#spaces?.findById(target.spaceId) ?? null, target, source.workspaceReference)
      }
      const origin = 'localReference' in source ? source.origin : source
      if (origin && 'spaceId' in origin)
        this.#requireSpaceBinding(origin)
      else if (origin && 'artifactId' in origin)
        this.#requireVisibleArtifact(origin)
      else if (origin && 'messageId' in origin)
        this.#requireHistoryInput(origin)
    }
    this.#assertCapacity(draftId, referencedResourceIds, incoming.map(({ source, metadata }) => ({ sizeBytes: isLiveReference(source) ? 0 : metadata.sizeBytes })))
    const { resources, created } = this.#repository.selectSources(draftId, incoming, new Date().toISOString())
    this.#publish(reason, created.map(({ resourceId, state }) => ({ resourceId, draftId, kind: 'created', state })))
    return resources.map(toPublicResource)
  }

  async selectSpaceFilePath(draftId: string, spaceId: string, path: string, reason: ComposerResourceChangeReason = 'selection'): Promise<BuddyComposerResource> {
    return this.#operations.track(async () => {
      const space = requireActiveSpace(this.#spaces?.findById(spaceId) ?? null)
      if (linuxWorkspaceOf(space))
        throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
      const bindings = [space.primaryDirectory, ...space.additionalDirectories].filter(binding => binding !== null)
      const requestedPath = isAbsolute(path) ? path : space.primaryDirectory ? join(space.primaryDirectory.canonicalRoot, path) : null
      if (!requestedPath)
        throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
      const resolution = await resolveGrantedPath(bindings.map(binding => ({ canonicalRoot: binding.canonicalRoot, grantId: binding.id, kind: 'workspace', root: binding.root })), requestedPath, 'existing')
      const binding = bindings.find(binding => binding.id === resolution.grantId)!
      return this.#selectSource({ draftId, resourceId: randomUUID(), source: { spaceId, bindingId: binding.id, relativePath: relative(binding.canonicalRoot, resolution.canonicalPath) } }, [], reason)
    })
  }

  async resolveInput(draftId: string, content: BuddyUserContentV1, scope: ComposerSourceScope = { branchId: null, conversationId: null, spaceId: null }, model?: Pick<ResolvedInteractiveModelSelection, 'input' | 'fileInputMimeTypes' | 'api'>, legacyResourceDraftId?: string): Promise<PreparedComposerInput> {
    content = copyEventSnapshot(content)
    scope = copyEventSnapshot(scope)
    model = model ? { ...model, input: [...model.input], fileInputMimeTypes: [...model.fileInputMimeTypes] } : undefined
    return this.#operations.track(async () => {
      const resourceIds = getBuddyUserContentResourceIds(content)
      if (resourceIds.length > BUDDY_ATTACHMENT_COUNT_LIMIT)
        throw new AttachmentError('VALIDATION_FAILED')
      const inherited = this.#editAttachments(scope, content.panelResourceIds)
      const resources = resourceIds.filter(id => !inherited.has(id)).map((resourceId) => {
        const candidate = this.#repository.findById(resourceId)
        const resource = this.#requireOwned({ draftId: candidate?.draftId === legacyResourceDraftId ? legacyResourceDraftId! : draftId, resourceId })
        if (resource.state !== 'ready')
          throw new AttachmentError(resource.state === 'failed' ? 'ATTACHMENT_NOT_FOUND' : 'VALIDATION_FAILED')
        if (resource.source && 'spaceId' in resource.source && resource.source.spaceId !== scope.spaceId)
          throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
        if (resource.source && 'conversationId' in resource.source && resource.source.conversationId !== scope.conversationId)
          throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
        return resource
      })
      const workspace = () => scope.spaceId && resources.length
        ? linuxWorkspaceOf(requireActiveSpace(this.#spaces?.findById(scope.spaceId) ?? null))
        : undefined
      const linux = workspace()
      const uploads: PreparedAttachmentUploads[] = []
      let settlement: { outcome: 'commit' | 'rollback' | 'retain', promise: Promise<void> } | undefined
      const validate = () => {
        if (settlement)
          throw new Error('COMPOSER_INPUT_SETTLED')
        if (!sameLinuxWorkspace(linux, workspace()))
          throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
        if (inherited.size && !sameAttachments(inherited, this.#editAttachments(scope, content.panelResourceIds)))
          throw new AttachmentError('ATTACHMENT_NOT_FOUND')
        for (const resource of resources) {
          if (resource.source && 'workspaceReference' in resource.source) {
            const reference = resource.source.workspaceReference
            requireWorkspaceResource(this.#spaces?.findById(reference.target.spaceId) ?? null, reference.target, reference)
          }
          const origin = resource.source && 'localReference' in resource.source ? resource.source.origin : undefined
          if (origin && 'spaceId' in origin)
            this.#requireSpaceBinding(origin)
          const current = this.#repository.findById(resource.resourceId)
          if (JSON.stringify(current) !== JSON.stringify(resource))
            throw new AttachmentError('ATTACHMENT_NOT_FOUND')
        }
      }
      const settle = (outcome: 'commit' | 'rollback' | 'retain') => {
        if (settlement) {
          return settlement.outcome === outcome
            ? settlement.promise
            : Promise.reject(new Error('COMPOSER_INPUT_SETTLED'))
        }
        const promise = (async () => {
          const failures: unknown[] = []
          for (const upload of uploads.toReversed()) {
            try {
              await upload[outcome]()
            }
            catch (error) { failures.push(error) }
          }
          if (failures.length)
            throw new AggregateError(failures, 'COMPOSER_INPUT_CLEANUP_FAILED')
        })()
        settlement = { outcome, promise }
        return promise
      }
      try {
        const result: BuddyUserMessageResourceSnapshot[] = Array.from(inherited, ([resourceId, attachment]) => ({ resourceId, attachmentId: attachment.id }))
        const unavailableDirectoryIds: string[] = []
        const orderedResources = resources.toSorted((left, right) => Number(isNewLocalReference(left)) - Number(isNewLocalReference(right)))
        let totalBytes = Array.from(inherited.values()).reduce((sum, attachment) => sum + attachment.sizeBytes, 0)
        for (const resource of orderedResources) {
          if (resource.source && 'workspaceReference' in resource.source) {
            const reference = resource.source.workspaceReference
            if (reference.target.spaceId !== scope.spaceId)
              throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
            const workspaceReference = await this.#inspectWorkspace(reference.target, reference)
            result.push({ resourceId: resource.resourceId, workspaceReference })
            continue
          }
          if (resource.source && 'localReference' in resource.source) {
            try {
              const snapshot = await this.#resolveLocalInput(resource, resource.source, scope, model, BUDDY_ATTACHMENT_TOTAL_BYTES_LIMIT - totalBytes, uploads, !!linux)
              const { attachmentId } = snapshot.input
              result.push(linux && attachmentId ? { resourceId: resource.resourceId, attachmentId } : snapshot.input)
              totalBytes += snapshot.bytes
            }
            catch (error) {
              if (linux || !content.body.some(paragraph => paragraph.content.some(node => node.type === 'text' && node.text.trim())) || !await isMissingDirectory(resource.source, error))
                throw error
              unavailableDirectoryIds.push(resource.resourceId)
            }
            continue
          }
          if (!resource.source) {
            totalBytes += resource.sizeBytes
            result.push({ attachmentId: resource.attachmentId!, resourceId: resource.resourceId })
            continue
          }
          const resolved = await this.#resolveSourceOrigin(resource.source, scope, !!linux)
          totalBytes += resolved.metadata.sizeBytes
          if (totalBytes > BUDDY_ATTACHMENT_TOTAL_BYTES_LIMIT)
            throw new AttachmentError('VALIDATION_FAILED')
          if (resolved.attachmentId) {
            result.push({ attachmentId: resolved.attachmentId, resourceId: resource.resourceId })
          }
          else {
            await validateResourceBytes(resolved.metadata, resolved.bytes)
            const upload = await this.#attachments.prepareUploads(draftId, [{ ...resolved.metadata, bytes: Uint8Array.from(resolved.bytes) }])
            uploads.push(upload)
            const [attachment] = upload.records
            if (!attachment)
              throw new AttachmentError('ATTACHMENT_NOT_FOUND')
            result.push({ attachmentId: attachment.id, resourceId: resource.resourceId })
          }
        }
        if (totalBytes > BUDDY_ATTACHMENT_TOTAL_BYTES_LIMIT)
          throw new AttachmentError('VALIDATION_FAILED')
        if (unavailableDirectoryIds.length && scope.spaceId) {
          // A missing child can also mean that the required working directory itself is gone.
          const primary = requireActiveSpace(this.#spaces?.findById(scope.spaceId) ?? null).primaryDirectory
          if (primary && !await readDirectoryIdentity(primary.root, primary.canonicalRoot))
            throw new BuddyServiceError('RESOURCE_UNAVAILABLE')
        }
        const snapshots = new Map(result.map(snapshot => [snapshot.resourceId, snapshot]))
        const inputs = resourceIds.filter(id => !unavailableDirectoryIds.includes(id)).map(id => snapshots.get(id)!)
        validate()
        return Object.freeze({
          inputs: copyEventSnapshot(inputs),
          ...(unavailableDirectoryIds.length ? { unavailableDirectoryIds: Object.freeze(unavailableDirectoryIds) } : {}),
          validate,
          commit: () => settle('commit'),
          rollback: () => settle('rollback'),
          retain: () => settle('retain'),
        })
      }
      catch (error) {
        try {
          await settle('rollback')
        }
        catch (cleanup) { throw new AggregateError([error, cleanup], 'COMPOSER_INPUT_PREPARATION_FAILED') }
        throw error
      }
    })
  }

  #resolveScope(input: BuddyComposerSourceList): ComposerSourceScope {
    if ((input.conversationId === null) !== (input.branchId === null))
      throw new BuddyServiceError('VALIDATION_FAILED')
    if (!input.conversationId)
      return { branchId: null, conversationId: null, spaceId: input.spaceId }
    const conversation = this.#conversations?.findById(input.conversationId)
    if (!conversation || conversation.deletedAt !== null)
      throw new BuddyServiceError('VALIDATION_FAILED')
    if (conversation.spaceId !== input.spaceId)
      throw new BuddyServiceError('VALIDATION_FAILED')
    if (!this.#conversations!.hasBranch(conversation.id, input.branchId!))
      throw new BuddyServiceError('VALIDATION_FAILED')
    return { branchId: input.branchId, conversationId: conversation.id, spaceId: conversation.spaceId }
  }

  async #listConversationSources(scope: ComposerSourceScope, input: BuddyComposerSourceList, signal: AbortSignal): Promise<BuddyComposerSourceOption[]> {
    if (!scope.conversationId || !scope.branchId)
      return []
    return conversationComposerSources({
      conversations: this.#conversations!,
      attachments: this.#attachments,
      publications: this.#publications,
      artifacts: this.#artifacts,
    }, this.#history, scope.conversationId, scope.branchId, scope.spaceId, input, signal)
  }

  async #resolveSource(source: BuddyComposerSource): Promise<{
    metadata: ReturnType<typeof normalizeAttachmentMetadata> & { nameSource?: 'file' | 'clipboard', sourcePath?: string }
    source: BuddyComposerSourceOrigin
  }> {
    if ('localPath' in source) {
      const localReference = await inspectLocalResource(source.localPath)
      return { metadata: { ...localReference, sourcePath: localReference.path }, source: { localReference } }
    }
    if ('resourceId' in source) {
      const snapshot = this.#resolveMessageResource(source)
      if (snapshot.workspaceReference) {
        const { target } = snapshot.workspaceReference
        if (this.#conversations?.findById(source.conversationId)?.spaceId !== target.spaceId)
          throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
        const workspaceReference = await this.#inspectWorkspace(target, snapshot.workspaceReference)
        return { metadata: workspaceReference, source: { workspaceReference } }
      }
      if (snapshot.localReference) {
        const { localReference, desktopVersion } = snapshot
        if (desktopVersion)
          await bindDesktopReference(localReference, desktopVersion)
        return { metadata: { ...localReference, sourcePath: localReference.path }, source: { localReference, desktopVersion, origin: source } }
      }
      return this.#resolveSource({ branchId: source.branchId, conversationId: source.conversationId, messageId: source.messageId, attachmentId: snapshot.attachmentId! })
    }
    if ('artifactId' in source) {
      this.#requireVisibleArtifact(source)
      const { artifact, path, linuxSnapshot } = await this.#resolveArtifactSource(source)
      const localReference = await inspectLocalResource(path)
      if (linuxSnapshot)
        return { metadata: normalizeAttachmentMetadata({ ...artifact, sizeBytes: localReference.sizeBytes }), source }
      return { metadata: { ...localReference, sourcePath: path }, source: { localReference, origin: source } }
    }
    if ('messageId' in source) {
      const attachment = this.#resolveMessageInput(source)
      return { metadata: storedAttachmentMetadata(attachment), source }
    }
    const space = requireActiveSpace(this.#spaces?.findById(source.spaceId) ?? null)
    if (linuxWorkspaceOf(space)) {
      if (!source.bindingRevision)
        throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
      const workspaceReference = await this.#inspectWorkspace({ spaceId: source.spaceId, directoryId: source.bindingId, path: source.relativePath, revision: source.bindingRevision })
      return { metadata: workspaceReference, source: { workspaceReference } }
    }
    const resolved = await this.#resolveSpaceFile(source)
    return { metadata: resolved.metadata, source: { localReference: resolved.localReference, origin: resolved.source } }
  }

  async #inspectWorkspace(target: SpaceFileTarget, reference?: BuddyWorkspaceResource): Promise<BuddyWorkspaceResource> {
    if (!this.#linuxFiles)
      throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
    const path = requireWorkspaceResource(this.#spaces?.findById(target.spaceId) ?? null, target, reference)
    const info = await this.#linuxFiles.inspect(target)
    if (info.path !== path || (reference && info.kind !== reference.kind))
      throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
    return buddyWorkspaceResourceSchema.parse({
      ...info,
      target,
      name: posix.basename(path) || path,
      mimeType: info.kind === 'directory' ? 'inode/directory' : inferFileMimeType(path),
    })
  }

  async #resolveSourceOrigin(source: BuddyComposerSourceOrigin, scope: ComposerSourceScope, linux: boolean): Promise<{
    attachmentId: string | null
    bytes: Uint8Array
    metadata: ReturnType<typeof normalizeAttachmentMetadata> & { nameSource?: 'file' | 'clipboard', sourcePath?: string }
  }> {
    if (isLiveReference(source))
      throw new AttachmentError('VALIDATION_FAILED')
    if ('artifactId' in source) {
      if (scope.branchId !== source.branchId)
        throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
      this.#requireVisibleArtifact(source)
      const resolved = await this.#resolveArtifactSource(source)
      if (linux && !resolved.linuxSnapshot)
        throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
      const bytes = await readBoundedFile(
        resolved.root,
        resolved.path,
        (isTextAttachmentMimeType(resolved.artifact.mimeType) ? BUDDY_TEXT_ATTACHMENT_BYTES_LIMIT : BUDDY_ATTACHMENT_TOTAL_BYTES_LIMIT) + 1,
      )
      const metadata = normalizeAttachmentMetadata({
        ...resolved.artifact,
        sizeBytes: bytes.byteLength,
      })
      return { attachmentId: null, bytes: Uint8Array.from(bytes), metadata: linux ? metadata : { ...metadata, sourcePath: resolved.path } }
    }
    if ('messageId' in source) {
      if (scope.branchId !== source.branchId)
        throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
      const attachment = this.#resolveMessageInput(source)
      return { attachmentId: attachment.id, bytes: new Uint8Array(), metadata: storedAttachmentMetadata(attachment) }
    }
    const resolved = await this.#resolveSpaceFile(source)
    if (resolved.source.bindingRevision !== source.bindingRevision)
      throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
    const metadata = { ...resolved.metadata, ...normalizeAttachmentMetadata(resolved.metadata) }
    const bytes = await readBoundedFile(resolved.root, resolved.path, metadata.sizeBytes + 1)
    return { attachmentId: null, bytes: Uint8Array.from(bytes), metadata }
  }

  #editAttachments(scope: ComposerSourceScope, selected: readonly string[]) {
    const attachments = new Map<string, AttachmentRecord>()
    const { conversationId, branchId, editMessageId: messageId } = scope
    if (!messageId || !conversationId || !branchId || !selected.length)
      return attachments
    const source = { conversationId, branchId, messageId }
    const content = readBuddyUserMessageContent(this.#requireHistoryInput(source).content)
    if (!content)
      return attachments
    for (const { resourceId, attachmentId } of content.resourceSnapshots) {
      if (!attachmentId || !selected.includes(resourceId) || !content.userContent.panelResourceIds.includes(resourceId))
        continue
      attachments.set(resourceId, this.#messageAttachment({ ...source, attachmentId }))
    }
    return attachments
  }

  #resolveMessageResource(source: BuddyMessageResourceSource): BuddyUserMessageResourceSnapshot {
    const message = this.#requireHistoryInput(source)
    const snapshot = readBuddyUserMessageContent(message.content)?.resourceSnapshots.find(item => item.resourceId === source.resourceId)
    if (!snapshot)
      throw new AttachmentError('ATTACHMENT_NOT_FOUND')
    return snapshot
  }

  async #resolveLocalInput(
    resource: ComposerResourceRecord,
    source: BuddyLocalResourceOrigin,
    scope: ComposerSourceScope,
    model: Pick<ResolvedInteractiveModelSelection, 'input' | 'fileInputMimeTypes' | 'api'> | undefined,
    remainingBytes: number,
    uploads?: PreparedAttachmentUploads[],
    linux = this.#linuxDraft(resource.draftId),
  ): Promise<{ bytes: number, input: BuddyUserMessageResourceSnapshot }> {
    const origin = source.origin
    if (origin && 'conversationId' in origin && (origin.conversationId !== scope.conversationId || origin.branchId !== scope.branchId))
      throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
    if (origin && 'resourceId' in origin) {
      const snapshot = this.#resolveMessageResource(origin)
      if (snapshot.localReference && snapshot.desktopVersion)
        await bindDesktopReference(snapshot.localReference, snapshot.desktopVersion)
      if (snapshot.localReference && !snapshot.desktopVersion && !snapshot.attachmentId) {
        const localReference = await inspectBoundReference(snapshot.localReference)
        return { bytes: 0, input: { localReference, resourceId: resource.resourceId } }
      }
      const attachment = snapshot.attachmentId ? this.#resolveMessageInput({ ...origin, attachmentId: snapshot.attachmentId }) : null
      return { bytes: attachment?.sizeBytes ?? 0, input: { ...snapshot, resourceId: resource.resourceId } }
    }
    if (origin && 'spaceId' in origin) {
      if (origin.spaceId !== scope.spaceId)
        throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
      const current = await this.#resolveSpaceFile(origin)
      if (current.source.bindingRevision !== origin.bindingRevision || current.path !== source.localReference.path)
        throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
    }
    if (origin && 'artifactId' in origin) {
      this.#requireVisibleArtifact(origin)
      if ((await this.#resolveArtifactSource(origin)).path !== source.localReference.path)
        throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
    }
    const localReference = await inspectBoundReference(source.localReference)
    if (linux && (localReference.kind !== 'file' || origin))
      throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
    const desktop = linux ? await bindDesktopReference(localReference, source.desktopVersion) : null
    const input: BuddyUserMessageResourceSnapshot = { resourceId: resource.resourceId, localReference, ...desktop }
    const nativeSupported = model && (isAttachmentImageMimeType(localReference.mimeType)
      ? model.input.includes('image')
      : isDocumentMimeType(localReference.mimeType) && model.fileInputMimeTypes.includes(localReference.mimeType))
    if (!uploads || localReference.kind !== 'file' || !nativeSupported || localReference.sizeBytes > remainingBytes)
      return { bytes: 0, input }
    try {
      normalizeAttachmentMetadata(localReference)
    }
    catch (error) {
      if (error instanceof AttachmentError && ['ATTACHMENT_TOO_LARGE', 'ATTACHMENT_UNSUPPORTED'].includes(error.code))
        return { bytes: 0, input }
      throw error
    }
    const signal = new AbortController().signal
    const bytes = desktop
      ? await withDesktopFile(desktop, signal, handle => readDesktopRange(handle, 0, localReference.sizeBytes, signal))
      : await readBoundedFile(dirname(localReference.path), localReference.path, localReference.sizeBytes + 1)
    await validateResourceBytes(localReference, bytes)
    const upload = await this.#attachments.prepareUploads(resource.draftId, [{ ...localReference, sourcePath: localReference.path, bytes: Uint8Array.from(bytes) }])
    uploads.push(upload)
    const [attachment] = upload.records
    if (!attachment)
      throw new AttachmentError('ATTACHMENT_NOT_FOUND')
    return { bytes: localReference.sizeBytes, input: { resourceId: resource.resourceId, localReference, attachmentId: attachment.id } }
  }

  #requireHistoryInput(source: Pick<BuddyMessageInputSource, 'conversationId' | 'branchId' | 'messageId'>) {
    if (this.#conversations?.findById(source.conversationId)?.deletedAt !== null)
      throw new BuddyServiceError('VALIDATION_FAILED')
    const message = this.#conversations.findMessageById(source.messageId, source)
    if (message?.role !== 'user')
      throw new AttachmentError('ATTACHMENT_NOT_FOUND')
    return message
  }

  #resolveMessageInput(source: BuddyMessageInputSource): AttachmentRecord {
    this.#requireHistoryInput(source)
    return this.#messageAttachment(source)
  }

  #messageAttachment(source: BuddyMessageInputSource): AttachmentRecord {
    const [attachment] = this.#attachments.getInputMetadata([source.attachmentId], source.conversationId)
    if (!attachment || attachment.messageId !== source.messageId)
      throw new AttachmentError('ATTACHMENT_NOT_FOUND')
    return attachment
  }

  #visibleArtifactIds(conversationId: string, branchId: string): Set<string> {
    return new Set(this.#publications.listPublishedArtifactIds(conversationId, branchId))
  }

  #requireVisibleArtifact(source: BuddyArtifactSource): void {
    if (this.#conversations?.findById(source.conversationId)?.deletedAt !== null)
      throw new BuddyServiceError('VALIDATION_FAILED')
    if (!this.#visibleArtifactIds(source.conversationId, source.branchId).has(source.artifactId))
      throw new AttachmentError('ATTACHMENT_NOT_FOUND')
  }

  async #resolveArtifactSource(source: BuddyArtifactSource): Promise<{
    linuxSnapshot: boolean
    artifact: ArtifactResource
    path: string
    root: string
  }> {
    const location = this.#artifacts?.resolveConversationArtifactLocation(
      source.conversationId,
      source.artifactId,
    )
    if (!location)
      throw new AttachmentError('ATTACHMENT_NOT_FOUND')
    const target = await resolveArtifactFile({ currentPath: location.canonicalPath })
    return { artifact: location.resource, path: target.path, root: target.root, linuxSnapshot: !!location.linuxSnapshot && target.kind === 'file' }
  }

  #requireSpaceBinding(source: BuddySpaceFileSource) {
    const space = requireActiveSpace(this.#spaces?.findById(source.spaceId) ?? null)
    if (linuxWorkspaceOf(space))
      throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
    const binding = [space.primaryDirectory, ...space.additionalDirectories].find(directory => directory?.id === source.bindingId)
    if (!binding || binding.revokedAt || (source.bindingRevision && source.bindingRevision !== binding.revision) || isAbsolute(source.relativePath))
      throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
    return binding
  }

  async #resolveSpaceFile(source: BuddySpaceFileSource): Promise<{
    metadata: ReturnType<typeof normalizeAttachmentMetadata> & { nameSource?: 'file' | 'clipboard', sourcePath?: string }
    path: string
    root: string
    source: BuddySpaceFileOrigin
    localReference: Awaited<ReturnType<typeof inspectLocalResource>>
  }> {
    const binding = this.#requireSpaceBinding(source)
    const resolution = await resolveGrantedPath([{
      canonicalRoot: binding.canonicalRoot,
      grantId: binding.id,
      kind: 'workspace',
      root: binding.root,
    }], join(binding.canonicalRoot, source.relativePath), 'existing')
    if (this.#sensitivePaths.matches(resolution.canonicalPath))
      throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
    const localReference = await inspectLocalResource(resolution.canonicalPath)
    if (localReference.path !== resolution.canonicalPath)
      throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
    return {
      metadata: { ...localReference, sourcePath: resolution.canonicalPath },
      localReference,
      path: resolution.canonicalPath,
      root: binding.canonicalRoot,
      source: { bindingId: binding.id, bindingRevision: binding.revision, relativePath: relative(binding.canonicalRoot, resolution.canonicalPath) || '.', spaceId: source.spaceId },
    }
  }

  async complete(input: BuddyComposerResourceComplete): Promise<BuddyComposerResource> {
    input = { ...input, bytes: Uint8Array.from(input.bytes) }
    return this.#operations.track(async () => {
      const resource = this.#requireOwned(input)
      if (resource.source)
        throw new AttachmentError('VALIDATION_FAILED')
      const contentHash = createHash('sha256').update(input.bytes).digest('hex')
      if (resource.state === 'ready') {
        if (resource.contentHash !== contentHash)
          throw new AttachmentError('VALIDATION_FAILED')
        return toPublicResource(resource)
      }
      if (resource.state !== 'importing' || this.#importing.has(input.resourceId))
        throw new AttachmentError('VALIDATION_FAILED')

      this.#importing.add(input.resourceId)
      let upload: PreparedAttachmentUploads | undefined
      try {
        await validateResourceBytes(resource, input.bytes)
        upload = await this.#attachments.prepareUploads(input.draftId, [{
          bytes: input.bytes,
          mimeType: resource.mimeType,
          name: resource.name,
          nameSource: resource.nameSource,
          sourcePath: resource.sourcePath,
        }])
        const [attachment] = upload.records
        if (!attachment)
          throw new AttachmentError('ATTACHMENT_NOT_FOUND')
        if (!this.#commit(input.draftId, 'import', () => this.#repository.finish({
          attachmentId: attachment.id,
          contentHash,
          draftId: input.draftId,
          now: new Date().toISOString(),
          resourceId: input.resourceId,
        }))) {
          throw new AttachmentError('VALIDATION_FAILED')
        }
        const ready = toPublicResource(this.#requireOwned(input))
        await upload.commit()
        return ready
      }
      catch (error) {
        if (readTransactionFailure(error)?.outcome === 'unknown') {
          await upload?.retain()
          throw error
        }
        if (upload) {
          let current: ComposerResourceRecord | null
          try {
            current = this.#repository.findById(input.resourceId)
          }
          catch (readError) {
            await upload.retain()
            throw new AggregateError([error, readError], 'COMPOSER_IMPORT_OWNERSHIP_UNKNOWN')
          }
          if (current?.attachmentId === upload.records[0]?.id) {
            await upload.commit()
            return toPublicResource(current)
          }
          await upload.rollback()
        }
        const failed = this.#fail(input)
        if (error instanceof AttachmentError && ['ATTACHMENT_INVALID', 'ATTACHMENT_UNSUPPORTED', 'ATTACHMENT_TOO_LARGE'].includes(error.code))
          throw error
        return failed
      }
      finally {
        this.#importing.delete(input.resourceId)
      }
    })
  }

  fail(input: BuddyComposerResourceTarget): BuddyComposerResource {
    this.#operations.assertAccepting()
    return this.#fail(input)
  }

  #fail(input: BuddyComposerResourceTarget): BuddyComposerResource {
    this.#requireOwned(input)
    this.#commit(input.draftId, 'import', () => this.#repository.fail(input.draftId, input.resourceId, 'IMPORT_FAILED', new Date().toISOString()))
    return toPublicResource(this.#requireOwned(input))
  }

  retry(input: BuddyComposerResourceTarget): BuddyComposerResource {
    this.#operations.assertAccepting()
    this.#requireOwned(input)
    if (this.#importing.has(input.resourceId))
      throw new AttachmentError('VALIDATION_FAILED')
    this.#commit(input.draftId, 'import', () => this.#repository.retry(input.draftId, input.resourceId, new Date().toISOString()))
    return toPublicResource(this.#requireOwned(input))
  }

  async registerFiles(input: {
    draftId: string
    paths: readonly string[]
    referencedResourceIds?: readonly string[]
  }): Promise<BuddyComposerResource[]> {
    return this.#operations.track(async () => {
      const { draftId, paths, referencedResourceIds = [] } = input
      if (!paths.length)
        return []
      const capacity = this.#remainingCapacity(draftId, referencedResourceIds)
      if (paths.length > capacity.count)
        throw new AttachmentError('ATTACHMENT_LIMIT_EXCEEDED')
      const locals = await Promise.all(paths.map(path => inspectLocalResource(path)))
      return this.#accept({
        draftId,
        resources: locals.map(resource => ({
          mimeType: resource.mimeType,
          name: resource.name,
          sourcePath: resource.path,
          storage: 'reference',
          resourceId: randomUUID(),
          sizeBytes: resource.sizeBytes,
        })),
      })
    })
  }

  recoverInterruptedImports(unavailableAttachmentIds: readonly string[] = []): void {
    this.#operations.assertAccepting()
    this.#commit({ unavailableAttachmentIds }, 'recovery', () => {
      this.#repository.interruptImports(new Date().toISOString())
      this.#repository.failUnavailableAttachments(unavailableAttachmentIds, new Date().toISOString())
    })
  }

  async cleanupDrafts(now = Date.now()): Promise<string[]> {
    return this.#operations.track(async () => {
      const cutoff = new Date(now - DRAFT_ATTACHMENT_RETENTION_MS).toISOString()
      const staleResources = this.#repository.listBefore(cutoff)
      const references = new Map<string, Set<string>>()
      const retainedAttachmentIds = new Set<string>()
      const removableByDraft = new Map<string, string[]>()

      for (const resource of staleResources) {
        let idsInDraft = references.get(resource.draftId)
        if (!idsInDraft) {
          const draft = this.#drafts?.findById(resource.draftId)
          idsInDraft = new Set(draft ? getBuddyUserContentResourceIds(draft.content) : [])
          references.set(resource.draftId, idsInDraft)
        }
        if (idsInDraft.has(resource.resourceId)) {
          if (resource.attachmentId)
            retainedAttachmentIds.add(resource.attachmentId)
          continue
        }
        const ids = removableByDraft.get(resource.draftId) ?? []
        ids.push(resource.resourceId)
        removableByDraft.set(resource.draftId, ids)
      }

      for (const [draftId, resourceIds] of removableByDraft)
        this.#commit(draftId, 'cleanup', () => this.#repository.remove(draftId, resourceIds))
      return this.#attachments.cleanupDrafts(now, retainedAttachmentIds)
    })
  }

  async discard(draftId: string): Promise<void> {
    return this.#operations.track(async () => {
      this.#commit(draftId, 'discard', () => this.#repository.remove(draftId, this.#repository.listForDraft(draftId).map(resource => resource.resourceId)))
      await this.#attachments.releaseDraft(draftId)
    })
  }

  async dispose(): Promise<void> {
    for (const search of this.#searches.values())
      search.abort()
    this.#searches.clear()
    this.#directories.dispose()
    this.#operations.stopAccepting()
    await this.#operations.drain()
    this.#disposed = true
    this.#changes.dispose()
  }

  #commit<T>(scope: string | { unavailableAttachmentIds: readonly string[] }, reason: ComposerResourceChangeReason, work: () => T): T {
    if (this.#disposed)
      throw new AttachmentError('RUNTIME_UNAVAILABLE')
    const current = typeof scope === 'string' ? this.#repository.listForDraft(scope) : this.#repository.listRecoveryTargets(scope.unavailableAttachmentIds)
    const before = new Map(current.map(resource => [resource.resourceId, resource]))
    try {
      return work()
    }
    finally {
      const updated = typeof scope === 'string' ? this.#repository.listForDraft(scope) : this.#repository.listByIds([...before.keys()])
      const after = new Map(updated.map(resource => [resource.resourceId, resource]))
      const resources: ComposerResourceChange['resources'][number][] = []
      for (const id of new Set([...before.keys(), ...after.keys()])) {
        const previous = before.get(id)
        const current = after.get(id)
        const semantic = (record: ComposerResourceRecord | undefined) => {
          if (!record)
            return null
          const { updatedAt: _updated, ...value } = record
          return value
        }
        if (JSON.stringify(semantic(previous)) === JSON.stringify(semantic(current)))
          continue
        resources.push({ resourceId: id, draftId: (current ?? previous)!.draftId, kind: !previous ? 'created' : !current ? 'removed' : 'changed', state: current?.state ?? null })
      }
      this.#publish(reason, resources)
    }
  }

  #publish(reason: ComposerResourceChangeReason, resources: ComposerResourceChange['resources']) {
    if (resources.length)
      this.#changes.fire(copyEventSnapshot({ revision: ++this.#revision, operationId: randomUUID(), reason, resources }))
  }

  #requireOwned(input: BuddyComposerResourceTarget): ComposerResourceRecord {
    const resource = this.#repository.findById(input.resourceId)
    if (!resource || resource.draftId !== input.draftId)
      throw new AttachmentError('ATTACHMENT_NOT_FOUND')
    return resource
  }

  #assertCapacity(
    draftId: string,
    referencedResourceIds: readonly string[],
    incoming: readonly Pick<BuddyComposerResource, 'sizeBytes'>[],
  ): void {
    const capacity = this.#remainingCapacity(draftId, referencedResourceIds)
    const incomingBytes = incoming.reduce((total, resource) => total + resource.sizeBytes, 0)
    if (incoming.length > capacity.count || incomingBytes > capacity.totalBytes)
      throw new AttachmentError('ATTACHMENT_LIMIT_EXCEEDED')
  }

  #remainingCapacity(draftId: string, referencedResourceIds: readonly string[]) {
    if (
      referencedResourceIds.length > BUDDY_ATTACHMENT_COUNT_LIMIT
      || new Set(referencedResourceIds).size !== referencedResourceIds.length
    ) {
      throw new AttachmentError('VALIDATION_FAILED')
    }
    const usedBytes = referencedResourceIds.reduce(
      (total, resourceId) => {
        const resource = this.#requireOwned({ draftId, resourceId })
        return total + (resource.source && isLiveReference(resource.source) ? 0 : resource.sizeBytes)
      },
      0,
    )
    if (usedBytes > BUDDY_ATTACHMENT_TOTAL_BYTES_LIMIT)
      throw new AttachmentError('VALIDATION_FAILED')
    return {
      count: BUDDY_ATTACHMENT_COUNT_LIMIT - referencedResourceIds.length,
      totalBytes: BUDDY_ATTACHMENT_TOTAL_BYTES_LIMIT - usedBytes,
    }
  }
}

async function inspectBoundReference(reference: BuddyLocalResourceOrigin['localReference']) {
  const current = await inspectLocalResource(reference.path)
  if (current.path !== reference.path || current.kind !== reference.kind)
    throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
  return current
}

async function isMissingDirectory(source: BuddyLocalResourceOrigin, error: unknown): Promise<boolean> {
  if (source.localReference.kind !== 'directory' || (source.origin && !('spaceId' in source.origin)))
    return false
  const missing = error instanceof GrantedPathError
    ? error.code === 'PATH_NOT_FOUND'
    : error instanceof AttachmentError && error.code === 'ATTACHMENT_NOT_FOUND' && (error.cause as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
  if (!missing)
    return false
  // ENOENT can mean a dangling link. Resolve the missing tail without creating it;
  // refuse a replaced leaf, a redirected parent or a path we cannot verify.
  const { path } = source.localReference
  const current = await resolveFilePath(path, 'create').catch(() => null)
  return current?.canonicalPath === path && !current.isDirectory && !current.isFile
}

function isLiveReference(source: BuddyComposerSourceOrigin): source is BuddyLocalResourceOrigin | { workspaceReference: BuddyWorkspaceResource } {
  return 'localReference' in source || 'workspaceReference' in source
}

function sameAttachments(before: Map<string, AttachmentRecord>, after: Map<string, AttachmentRecord>) {
  return before.size === after.size && Array.from(before).every(([id, file]) => file.id === after.get(id)?.id)
}

function isNewLocalReference(resource: ComposerResourceRecord): boolean {
  return Boolean(resource.source && 'localReference' in resource.source && !(resource.source.origin && 'resourceId' in resource.source.origin))
}

function toPublicResource(resource: ComposerResourceRecord): BuddyComposerResource {
  const localReference = resource.source && 'localReference' in resource.source ? resource.source.localReference : undefined
  const reference = resource.source && 'workspaceReference' in resource.source ? resource.source.workspaceReference : localReference
  const base = {
    draftId: resource.draftId,
    kind: reference?.kind === 'directory' ? 'directory' as const : reference?.mimeType.startsWith('image/') ? 'image' as const : getAttachmentKind(resource.mimeType),
    localReference,
    mimeType: resource.mimeType,
    name: resource.name,
    nameSource: resource.nameSource,
    sourcePath: resource.sourcePath,
    resourceId: resource.resourceId,
    sizeBytes: resource.sizeBytes,
  }
  switch (resource.state) {
    case 'ready': return resource.source
      ? {
          ...base,
          previewUrl: null,
          source: resource.source,
          state: 'ready',
        }
      : {
          ...base,
          attachmentId: resource.attachmentId!,
          previewUrl: base.kind === 'image' ? `lexora-attachment://preview/${resource.attachmentId}` : null,
          state: 'ready',
        }
    case 'failed': return { ...base, errorCode: resource.errorCode!, state: 'failed' }
    case 'importing': return { ...base, state: 'importing' }
  }
}
