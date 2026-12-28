import type { LocalChatApi } from '@buddy-electron/shared/localChatApi'
import type { BuddyComposerResource, BuddyComposerSource, BuddySpaceFileSource } from '@buddy-shared/conversation/composerResource'
import type { Ref } from 'vue'
import type { ComposerResourcesState, ComposerResourceView } from './typing'
import { BUDDY_ATTACHMENT_COUNT_LIMIT, BUDDY_ATTACHMENT_TOTAL_BYTES_LIMIT } from '@buddy-shared/conversation/attachmentPolicy'
import { localResourcePathSchema } from '@buddy-shared/conversation/localResource'
import { formatLocalChatPublicError, parseLocalChatPublicError } from '@buddy-shared/runtime/localChatError'
import { computed, shallowReactive } from 'vue'
import { composerFileKind, exceedsSnapshotLimit, isInvalidDesktopReference, localReferenceOf, workspaceReferenceOf } from '../../model/composer/composerFileInput'

interface UseComposerResourcesOptions {
  api: LocalChatApi['composerResources']
  isLinuxWorkspace: Readonly<Ref<boolean>>
  onLocalReferenceRejected: () => void
  draftId: Readonly<Ref<string>>
  getReferencedIds: (draftId: string) => readonly string[]
  onError: (error: unknown) => void
  onLimitExceeded: () => void
  onRejected: (draftId: string, resourceIds: readonly string[]) => void
}

export function useComposerResources(options: UseComposerResourcesOptions): ComposerResourcesState {
  const entries = shallowReactive(new Map<string, ComposerResourceView>())
  const sources = new Map<string, File>()
  const accepting = new Set<Promise<void>>()
  const pendingResourceIds = new Set<string>()
  const pendingSelections = new Map<string, string>()
  const rejectedIds = shallowReactive(new Set<string>())
  const resources = computed(() => [...entries.values()].filter(entry => entry.resource.draftId === options.draftId.value))

  let disposed = false
  const dirtyDrafts = new Set<string>()
  const revisions = new Map<string, number>()
  let refreshing = false
  const stopChanges = options.api.onChanged(({ draftIds, createdResourceIds }) => {
    for (const id of draftIds) {
      if (createdResourceIds?.length && createdResourceIds.every(key => pendingSelections.get(key) === id || entries.get(key)?.resource.draftId === id))
        continue
      if (id === options.draftId.value || [...entries.values()].some(entry => entry.resource.draftId === id))
        refresh(id)
    }
  })

  function refresh(draftId: string) {
    if (disposed)
      return
    revisions.set(draftId, (revisions.get(draftId) ?? 0) + 1)
    dirtyDrafts.add(draftId)
    if (!refreshing) {
      refreshing = true
      queueMicrotask(() => {
        void reconcile()
      })
    }
  }

  async function reconcile() {
    const failures = new Map<string, number>()
    try {
      while (dirtyDrafts.size) {
        if (disposed)
          break
        const draftId = dirtyDrafts.values().next().value!
        dirtyDrafts.delete(draftId)
        const revision = revisions.get(draftId)
        try {
          const current = await options.api.list(draftId)
          if (disposed || revisions.get(draftId) !== revision)
            continue
          const ids = new Set(current.map(resource => resource.resourceId))
          for (const [id, entry] of entries) {
            if (entry.accepted && entry.resource.draftId === draftId && !ids.has(id))
              entries.delete(id)
          }
          for (const resource of current) update(resource, true, true)
        }
        catch (error) {
          const attempt = (failures.get(draftId) ?? 0) + 1
          failures.set(draftId, attempt)
          if (attempt < 3)
            dirtyDrafts.add(draftId)
          else options.onError(error)
        }
      }
    }
    finally { refreshing = false }
  }

  function update(resource: BuddyComposerResource, accepted = true, authoritative = false) {
    if (disposed || rejectedIds.has(resource.resourceId))
      return
    if (resource.state === 'ready')
      sources.delete(resource.resourceId)
    const canRetry = sources.has(resource.resourceId) || (!accepted && Boolean(resource.sourcePath))
    entries.set(resource.resourceId, { accepted, canRetry, resource })
    if (accepted && !authoritative && revisions.has(resource.draftId))
      refresh(resource.draftId)
  }

  async function complete(resource: BuddyComposerResource) {
    const file = sources.get(resource.resourceId)
    if (!file)
      return
    try {
      const bytes = await file.arrayBuffer().catch(() => {
        throw attachmentImportFailure()
      })
      const completed = await options.api.complete({
        bytes: new Uint8Array(bytes),
        draftId: resource.draftId,
        resourceId: resource.resourceId,
      })
      update(completed)
      if (completed.state === 'failed')
        options.onError(attachmentImportFailure())
    }
    catch (error) {
      try {
        update(await options.api.fail({ draftId: resource.draftId, resourceId: resource.resourceId }))
      }
      catch {
        update({ ...metadata(resource), errorCode: 'IMPORT_INTERRUPTED', state: 'failed' })
      }
      options.onError(error)
    }
  }

  function rejectBatch(draftId: string, incoming: readonly BuddyComposerResource[]) {
    const ids = incoming.map(resource => resource.resourceId)
    for (const id of ids) {
      rejectedIds.add(id)
      entries.delete(id)
      sources.delete(id)
    }
    options.onRejected(draftId, ids)
  }

  async function accept(draftId: string, incoming: readonly BuddyComposerResource[], waitForCompletion = false) {
    const linux = options.isLinuxWorkspace.value
    let accepted: readonly BuddyComposerResource[]
    try {
      accepted = await options.api.accept({
        draftId,
        resources: incoming.map(({ resourceId, name, nameSource, mimeType, sizeBytes, sourcePath }) => ({
          resourceId,
          name,
          nameSource,
          mimeType,
          sizeBytes,
          ...sourcePath ? { sourcePath, storage: 'reference' as const } : { storage: 'snapshot' as const },
        })),
      })
    }
    catch (error) {
      const persisted = await options.api.list(draftId)
      accepted = incoming.flatMap(resource => persisted.filter(item => item.resourceId === resource.resourceId))
      if (accepted.length !== incoming.length) {
        rejectBatch(draftId, incoming)
        throw error
      }
    }
    if (linux && accepted.some(isInvalidDesktopReference)) {
      rejectBatch(draftId, incoming)
      options.onLocalReferenceRejected()
      return
    }
    const completing: Promise<void>[] = []
    for (const resource of accepted) {
      update(resource)
      if (resource.state === 'importing')
        completing.push(complete(resource))
    }
    if (waitForCompletion)
      await Promise.all(completing)
  }

  function startImport(files: readonly File[], origin: 'file' | 'clipboard', mode: 'auto' | 'snapshot' = 'auto') {
    const currentIds = new Set([
      ...options.getReferencedIds(options.draftId.value),
      ...[...pendingResourceIds].filter(id => entries.get(id)?.resource.draftId === options.draftId.value),
    ])
    const empty = { ids: [], pending: Promise.resolve() }
    if (options.isLinuxWorkspace.value && (!files.length || files.some(file => file.webkitRelativePath || !file.name.trim() || /[/\\\0]/.test(file.name)))) {
      options.onLocalReferenceRejected()
      return empty
    }
    if (!files.length)
      return empty
    if (currentIds.size + files.length > BUDDY_ATTACHMENT_COUNT_LIMIT) {
      options.onLimitExceeded()
      return empty
    }
    const selected: { file: File, sourcePath?: string }[] = []
    let snapshotBytes = totalBytes(currentIds)
    for (const file of files) {
      let sourcePath: string | undefined
      try {
        if (mode === 'auto')
          sourcePath = window.lexoraDesktop?.clipboard.getFilePath(file) || undefined
      }
      catch {
        options.onError(attachmentImportFailure())
        return empty
      }
      if (sourcePath && !localResourcePathSchema.safeParse(sourcePath).success) {
        options.onLocalReferenceRejected()
        return empty
      }
      if (!sourcePath) {
        if (exceedsSnapshotLimit(file)) {
          options.onError(new Error(formatLocalChatPublicError({ code: 'ATTACHMENT_TOO_LARGE', retryable: false })))
          return empty
        }
        snapshotBytes += file.size
      }
      selected.push({ file, sourcePath })
    }
    if (snapshotBytes > BUDDY_ATTACHMENT_TOTAL_BYTES_LIMIT) {
      options.onLimitExceeded()
      return empty
    }
    const draftId = options.draftId.value
    const incoming = selected.map(({ file, sourcePath }): BuddyComposerResource => {
      const resourceId = crypto.randomUUID()
      pendingResourceIds.add(resourceId)
      if (!sourcePath)
        sources.set(resourceId, file)
      const resource: BuddyComposerResource = {
        draftId,
        kind: composerFileKind(file),
        mimeType: file.type,
        name: file.name,
        nameSource: origin === 'clipboard' && !sourcePath ? 'clipboard' : 'file',
        ...sourcePath ? { sourcePath } : {},
        resourceId,
        sizeBytes: file.size,
        state: 'importing',
      }
      update(resource, false)
      return resource
    })
    const pending = accept(draftId, incoming, mode === 'snapshot').catch((error) => {
      for (const resource of incoming) {
        if (entries.get(resource.resourceId)?.accepted === false)
          update({ ...metadata(resource), errorCode: 'IMPORT_INTERRUPTED', state: 'failed' }, false)
      }
      options.onError(error)
    }).finally(() => {
      accepting.delete(pending)
      for (const resource of incoming) pendingResourceIds.delete(resource.resourceId)
    })
    accepting.add(pending)
    return { ids: incoming.map(resource => resource.resourceId), pending }
  }

  async function retry(resourceId: string) {
    const entry = entries.get(resourceId)
    if (!entry || !entry.canRetry || entry.resource.state !== 'failed')
      return
    try {
      if (!entry.accepted) {
        const pending = accept(entry.resource.draftId, [entry.resource])
        accepting.add(pending)
        try {
          await pending
        }
        finally {
          accepting.delete(pending)
        }
      }
      else {
        const resource = await options.api.retry({ draftId: entry.resource.draftId, resourceId })
        update(resource)
        if (resource.state === 'importing')
          await complete(resource)
      }
    }
    catch (error) {
      options.onError(error)
    }
  }

  async function selectSources(sources: readonly BuddyComposerSource[], draftId: string, pending: readonly string[]) {
    const linux = options.isLinuxWorkspace.value
    if (linux && sources.some(source => 'localPath' in source)) {
      options.onLocalReferenceRejected()
      return []
    }
    const items = sources.map(source => ({ resourceId: crypto.randomUUID(), source }))
    const referenced = [...new Set([...options.getReferencedIds(draftId), ...pending])]
    for (const item of items)
      pendingSelections.set(item.resourceId, draftId)
    try {
      const selected = items.length === 1
        ? [await options.api.selectSource({ draftId, ...items[0]! }, referenced)]
        : await options.api.selectSources({ draftId, sources: items }, referenced)
      if (linux && selected.some(isInvalidDesktopReference)) {
        options.onLocalReferenceRejected()
        return []
      }
      for (const resource of selected)
        update(resource)
      return selected.map(resource => resource.resourceId)
    }
    catch (error) {
      refresh(draftId)
      handleSelectionError(error)
      return []
    }
    finally {
      for (const item of items)
        pendingSelections.delete(item.resourceId)
    }
  }

  async function importSnapshot(file: File, origin: 'file' | 'clipboard') {
    const { ids, pending } = startImport([file], origin, 'snapshot')
    await pending
    const id = ids[0]
    return !disposed && id && entries.get(id)?.resource.state === 'ready' ? id : null
  }

  return {
    importFileSnapshot: file => importSnapshot(file, 'file'),
    dispose() {
      disposed = true
      stopChanges()
      dirtyDrafts.clear()
    },
    selectSources,
    async selectSource(source: BuddyComposerSource, draftId = options.draftId.value, pending: readonly string[] = []) {
      const [id] = await selectSources([source], draftId, pending)
      return id ?? null
    },
    async selectSpaceFile(source: BuddySpaceFileSource, draftId = options.draftId.value) {
      try {
        const resource = await options.api.selectSpaceFile(
          { draftId, resourceId: crypto.randomUUID(), source },
          options.getReferencedIds(draftId),
        )
        update(resource)
        return resource.resourceId
      }
      catch (error) {
        handleSelectionError(error)
        return null
      }
    },
    begin: (files, origin = 'file') => startImport(files, origin).ids,
    importText(text) {
      const file = new File([text], `pasted-text-${crypto.randomUUID().slice(0, 8)}.txt`, { type: 'text/plain' })
      return importSnapshot(file, 'clipboard')
    },
    readText(resourceId) {
      const resource = entries.get(resourceId)?.resource
      if (!resource || resource.draftId !== options.draftId.value)
        return Promise.reject(new Error('Resource does not belong to the current draft'))
      return options.api.readText({ draftId: resource.draftId, resourceId })
    },
    rejectedIds,
    resources,
    retry,
    async restore(draftId: string) {
      for (const resource of await options.api.list(draftId)) {
        if (!entries.has(resource.resourceId))
          update(resource)
      }
    },
    async selectFiles(draftId: string) {
      const linux = options.isLinuxWorkspace.value
      try {
        const selected = await options.api.selectFiles(draftId, options.getReferencedIds(draftId))
        if (linux && selected.some(isInvalidDesktopReference)) {
          options.onLocalReferenceRejected()
          return []
        }
        for (const resource of selected)
          update(resource)
        return selected.map(resource => resource.resourceId)
      }
      catch (error) {
        if (isAttachmentLimitError(error)) {
          options.onLimitExceeded()
          return []
        }
        throw error
      }
    },
    async whenAccepted() {
      await Promise.allSettled(accepting)
      if ([...entries.values()].some(entry => !entry.accepted && options.getReferencedIds(entry.resource.draftId).includes(entry.resource.resourceId)))
        throw new Error('Resource acceptance is pending')
    },
  }

  function totalBytes(ids: ReadonlySet<string>): number {
    return [...ids].reduce((total, id) => {
      const entry = entries.get(id)
      if (!entry || localReferenceOf(entry.resource) || workspaceReferenceOf(entry.resource) || (!entry.accepted && entry.resource.sourcePath))
        return total
      return total + entry.resource.sizeBytes
    }, 0)
  }

  function handleSelectionError(error: unknown) {
    if (isAttachmentLimitError(error))
      options.onLimitExceeded()
    else
      options.onError(error)
  }
}

function attachmentImportFailure() {
  return new Error(formatLocalChatPublicError({ code: 'ATTACHMENT_IMPORT_FAILED', retryable: true }))
}

function isAttachmentLimitError(error: unknown): boolean {
  return error instanceof Error
    && parseLocalChatPublicError(error.message)?.code === 'ATTACHMENT_LIMIT_EXCEEDED'
}

function metadata(resource: BuddyComposerResource) {
  const { draftId, kind, mimeType, name, nameSource, resourceId, sizeBytes, sourcePath } = resource
  return { draftId, kind, mimeType, name, nameSource, resourceId, sizeBytes, sourcePath }
}
