import type { LocalChatApi } from '@buddy-electron/shared/localChatApi'
import type { BuddyComposerResource, BuddyComposerSource, BuddySpaceFileSource } from '@buddy-shared/conversation/composerResource'
import type { Ref } from 'vue'
import type { ComposerResourcesState, ComposerResourceView } from './typing'
import { BUDDY_ATTACHMENT_COUNT_LIMIT, BUDDY_ATTACHMENT_TOTAL_BYTES_LIMIT } from '@buddy-shared/conversation/attachmentPolicy'
import { formatLocalChatPublicError, parseLocalChatPublicError } from '@buddy-shared/runtime/localChatError'
import { computed, shallowReactive } from 'vue'
import { composerFileKind, exceedsFileCopyLimit, requiresLocalFileAccess, workspaceReferenceOf } from '../../model/composer/composerFileCopy'

interface UseComposerResourcesOptions {
  api: LocalChatApi['composerResources']
  copyLocalFiles?: Readonly<Ref<boolean>>
  onLocalReferenceRejected?: () => void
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
  const rejectedIds = shallowReactive(new Set<string>())
  const resources = computed(() => [...entries.values()].filter(entry => entry.resource.draftId === options.draftId.value))

  let disposed = false
  const dirtyDrafts = new Set<string>()
  const revisions = new Map<string, number>()
  let refreshing = false
  const stopChanges = options.api.onChanged(({ draftIds }) => {
    for (const id of draftIds) {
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
    if (disposed)
      return
    if (resource.state === 'ready')
      sources.delete(resource.resourceId)
    entries.set(resource.resourceId, { accepted, canRetry: sources.has(resource.resourceId), resource })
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

  async function accept(draftId: string, incoming: readonly BuddyComposerResource[], waitForCompletion = false) {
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
        const ids = incoming.map(resource => resource.resourceId)
        for (const id of ids) {
          rejectedIds.add(id)
          entries.delete(id)
          sources.delete(id)
        }
        options.onRejected(draftId, ids)
        throw error
      }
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

  function startImport(files: readonly File[], origin: 'file' | 'clipboard', waitForCompletion = false) {
    const currentIds = new Set([
      ...options.getReferencedIds(options.draftId.value),
      ...[...pendingResourceIds].filter(id => entries.get(id)?.resource.draftId === options.draftId.value),
    ])
    const empty = { ids: [], pending: Promise.resolve() }
    if (!files.length) {
      if (options.copyLocalFiles?.value)
        options.onLocalReferenceRejected?.()
      return empty
    }
    if (currentIds.size + files.length > BUDDY_ATTACHMENT_COUNT_LIMIT) {
      options.onLimitExceeded()
      return empty
    }
    const copy = options.copyLocalFiles?.value
    if (copy && files.some(file => file.webkitRelativePath || /[/\\\0]/.test(file.name))) {
      options.onLocalReferenceRejected?.()
      return empty
    }
    if (copy && files.some(exceedsFileCopyLimit)) {
      options.onError(new Error(formatLocalChatPublicError({ code: 'ATTACHMENT_TOO_LARGE', retryable: false })))
      return empty
    }
    const selected = files.map(file => ({
      file,
      sourcePath: copy ? undefined : window.lexoraDesktop?.clipboard.getFilePath(file) || undefined,
    }))
    if (totalBytes(currentIds) + selected.reduce((total, { file, sourcePath }) => total + (sourcePath ? 0 : file.size), 0) > BUDDY_ATTACHMENT_TOTAL_BYTES_LIMIT) {
      options.onLimitExceeded()
      return empty
    }
    const draftId = options.draftId.value
    const incoming = selected.map(({ file, sourcePath }): BuddyComposerResource => {
      const resourceId = crypto.randomUUID()
      pendingResourceIds.add(resourceId)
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
    const pending = accept(draftId, incoming, waitForCompletion).catch((error) => {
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
    if (options.copyLocalFiles?.value && requiresLocalFileAccess(entry.resource)) {
      options.onLocalReferenceRejected?.()
      return
    }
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

  return {
    async importFileSnapshot(file: File) {
      const transfer = startImport([file], 'file', true)
      await transfer.pending
      const id = transfer.ids[0]
      return id && entries.get(id)?.resource.state === 'ready' ? id : null
    },
    dispose() {
      disposed = true
      stopChanges()
      dirtyDrafts.clear()
    },
    async selectSource(source: BuddyComposerSource, draftId = options.draftId.value, pending: readonly string[] = []) {
      if (options.copyLocalFiles?.value && 'localPath' in source) {
        options.onLocalReferenceRejected?.()
        return null
      }
      try {
        const resource = await options.api.selectSource(
          { draftId, resourceId: crypto.randomUUID(), source },
          [...new Set([...options.getReferencedIds(draftId), ...pending])],
        )
        update(resource)
        return resource.resourceId
      }
      catch (error) {
        handleSelectionError(error)
        return null
      }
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
    async importText(text) {
      const file = new File([text], `pasted-text-${crypto.randomUUID().slice(0, 8)}.txt`, { type: 'text/plain' })
      const { ids, pending } = startImport([file], 'clipboard', true)
      await pending
      const id = ids[0]
      return !disposed && id && entries.get(id)?.resource.state === 'ready' ? id : null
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
      if (options.copyLocalFiles?.value) {
        options.onLocalReferenceRejected?.()
        return []
      }
      try {
        const selected = await options.api.selectFiles(draftId, options.getReferencedIds(draftId))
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
      if (!entry || entry.resource.localReference || workspaceReferenceOf(entry.resource) || (!entry.accepted && entry.resource.sourcePath))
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
