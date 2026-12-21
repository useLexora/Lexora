import type { Static } from 'typebox'
import type { BuddyCapabilityContext } from '../agent/extensions/BuddyCapability'
import type { AttachmentService } from '../attachments/AttachmentService'
import type { ExecutionRepository } from '../storage/executionRepository'
import type { ExtensionReferenceRepository, ReferenceSnapshot } from '../storage/extensionReferenceRepository'
import type { SessionReferenceScope } from '../storage/sessionReferenceRepository'
import type { referenceListParameters, referenceReadParameters } from './referenceSnapshotToolContract'
import { isTextAttachmentMimeType } from '../../../shared/conversation/attachmentPolicy'
import { resourceQuoteSnapshot } from '../../../shared/conversation/buddyResourceQuoteText'
import { readTextMaterialPage, TEXT_MATERIAL_READ_MAX_BYTES } from '../../../shared/conversation/textMaterialRead'

import { readDesktopRange, withDesktopFile } from '../attachments/desktopReference'
import { LinuxTextPageReader } from '../spaces/linuxTextPage'

export interface ReferenceSnapshotAccessOptions extends Pick<BuddyCapabilityContext, 'linuxWorkspace' | 'linuxSessionWorkspace'> {
  conversationId: string
  getRunId: () => string | undefined
  references: ExtensionReferenceRepository
  executions?: Pick<ExecutionRepository, 'find' | 'listAttachments' | 'attachmentMessages'>
  attachments?: Pick<AttachmentService, 'getInputMetadata' | 'readText'> & Partial<Pick<AttachmentService, 'readSnapshotBytes' | 'prepareSnapshotDelivery'>>
  signal: AbortSignal
}

export class ReferenceSnapshotAccess {
  readonly options: ReferenceSnapshotAccessOptions
  readonly #desktopText = new LinuxTextPageReader()

  constructor(options: ReferenceSnapshotAccessOptions) {
    this.options = options
  }

  available(kind: 'all' | 'attachment' | 'archive' = 'all'): boolean {
    try {
      const { scope } = this.#capture()
      return (kind === 'all' && this.options.references.snapshots(scope, { offset: 0, limit: 1 }).items.length > 0)
        || this.#attachmentSnapshots(scope, { limit: 1, archiveOnly: kind === 'archive' }).total > 0
    }
    catch { return false }
  }

  list(input: Static<typeof referenceListParameters>, signal?: AbortSignal) {
    const captured = this.#capture(signal)
    const offset = input.offset ?? 0
    const limit = input.limit ?? 20
    const page = this.options.references.snapshots(captured.scope, { ...input, offset, limit })
    const attachments = this.#attachmentSnapshots(captured.scope, { ...input, offset: Math.max(0, offset - page.total), limit: Math.max(0, limit - page.items.length) })
    const total = page.total + attachments.total
    if (offset > total)
      throw new Error('REFERENCE_OFFSET_OUT_OF_RANGE')
    const items = page.items.map(snapshot => ({ ...referenceMetadata(snapshot, !!this.options.linuxWorkspace), excerpt: readTextMaterialPage(snapshot.quote.text, { limit: 256 }).text }))
    const result = {
      items: [
        ...items,
        ...attachments.items.map(snapshot => ({
          referenceId: snapshot.referenceId,
          sourceMessageId: snapshot.sourceMessageId,
          kind: 'attachment' as const,
          sourceKind: snapshot.desktop ? 'desktop' : 'attachment',
          title: snapshot.record.name,
          sizeBytes: snapshot.record.sizeBytes,
          ...this.options.linuxWorkspace || !isTextAttachmentMimeType(snapshot.record.mimeType) ? { mimeType: snapshot.record.mimeType, textReadable: isTextAttachmentMimeType(snapshot.record.mimeType) } : {},
        })),
      ],
      total,
      nextOffset: offset + limit < total ? offset + limit : null,
    }
    let used = 0
    const bounded = result.items.filter((item) => {
      used += new TextEncoder().encode(JSON.stringify(item)).byteLength
      return used <= TEXT_MATERIAL_READ_MAX_BYTES
    })
    if (bounded.length !== result.items.length) {
      result.items = bounded
      result.nextOffset = offset + bounded.length
    }
    this.#assertCurrent(captured, signal)
    return result
  }

  read(input: Static<typeof referenceReadParameters>, signal?: AbortSignal) {
    if (input.kind === 'attachment')
      throw new Error('REFERENCE_ATTACHMENT_REQUIRES_ASYNC_READ')
    const captured = this.#capture(signal)
    const page = this.options.references.snapshots(captured.scope, { sourceMessageId: input.sourceMessageId, referenceId: input.referenceId, kind: input.kind, offset: 0, limit: 2 })
    const snapshot = page.items[0]
    if (page.total !== 1 || !snapshot)
      throw new Error('REFERENCE_NOT_AUTHORIZED')
    const offset = input.offset ?? 0
    const text = snapshot.quote.text
    if (offset > text.length)
      throw new Error('REFERENCE_OFFSET_OUT_OF_RANGE')
    const result = {
      ...referenceMetadata(snapshot, !!this.options.linuxWorkspace),
      ...this.options.linuxWorkspace && snapshot.kind === 'resource' ? { source: undefined, sourceMetadataOmitted: true } : readableSourceMetadata(snapshot),
      state: 'snapshot' as const,
      ...readTextMaterialPage(text, { offset, limit: input.limit, maxBytes: TEXT_MATERIAL_READ_MAX_BYTES, maxJsonBytes: TEXT_MATERIAL_READ_MAX_BYTES }),
    }
    this.#assertCurrent(captured, signal)
    return result
  }

  authorizeRead(input: Static<typeof referenceReadParameters>, signal?: AbortSignal) {
    if (input.kind !== 'attachment') {
      this.read(input, signal)
      return
    }
    this.bindAttachment(input, signal, 'text')
  }

  bindDesktop(input: { sourceMessageId: string, referenceId: string }, signal?: AbortSignal) {
    const { desktop, assertCurrent } = this.bindAttachment(input, signal)
    if (!desktop)
      throw new Error('REFERENCE_NOT_AUTHORIZED')
    return { desktop, assertCurrent }
  }

  bindAttachment(input: { sourceMessageId: string, referenceId: string }, signal?: AbortSignal, format?: 'text' | 'archive') {
    const captured = this.#capture(signal)
    const identity = { sourceMessageId: input.sourceMessageId, referenceId: input.referenceId, archiveOnly: format === 'archive' }
    const snapshot = this.#requireAttachment(captured.scope, identity)
    if (format === 'text' && !isTextAttachmentMimeType(snapshot.record.mimeType))
      throw new Error('REFERENCE_NOT_TEXT')
    return {
      runId: captured.runId,
      sourceMessageId: identity.sourceMessageId,
      referenceId: identity.referenceId,
      attachmentId: snapshot.attachmentId,
      desktop: snapshot.desktop,
      name: snapshot.record.name,
      sizeBytes: snapshot.record.sizeBytes,
      assertCurrent: (signal?: AbortSignal) => {
        this.#assertCurrent(captured, signal)
        const current = this.#requireAttachment(captured.scope, identity)
        if (current.attachmentId !== snapshot.attachmentId || current.desktop?.desktopVersion !== snapshot.desktop?.desktopVersion
          || current.location !== snapshot.location || current.record.sizeBytes !== snapshot.record.sizeBytes) {
          throw new Error('REFERENCE_SCOPE_CHANGED')
        }
      },
    }
  }

  async readMaterial(input: Static<typeof referenceReadParameters>, signal?: AbortSignal) {
    if (input.kind !== 'attachment')
      return this.read(input, signal)
    const snapshot = this.bindAttachment(input, signal, 'text')
    const active = signal ? AbortSignal.any([this.options.signal, signal]) : this.options.signal
    if (snapshot.desktop) {
      const { desktopVersion, localReference: file } = snapshot.desktop
      const page = await withDesktopFile(snapshot.desktop, active, handle => this.#desktopText.readUnits({
        identity: desktopVersion,
        path: file.path,
        size: file.sizeBytes,
        read: (start, length) => readDesktopRange(handle, start, length, active),
      }, input.offset, input.limit, active)).catch((error: unknown) => {
        active.throwIfAborted()
        if (error instanceof Error && !('code' in error))
          throw error
        throw new Error('REFERENCE_FILE_UNAVAILABLE')
      })
      snapshot.assertCurrent(active)
      return {
        sourceMessageId: snapshot.sourceMessageId,
        referenceId: snapshot.referenceId,
        kind: 'attachment' as const,
        sourceKind: 'desktop',
        title: snapshot.name,
        state: 'current' as const,
        ...page,
      }
    }
    const text = await this.options.attachments!.readText(snapshot.attachmentId!, null, this.options.conversationId, {
      runId: snapshot.runId,
      signal: active,
    })
    snapshot.assertCurrent(signal)
    return {
      sourceMessageId: snapshot.sourceMessageId,
      referenceId: snapshot.referenceId,
      kind: 'attachment' as const,
      sourceKind: 'attachment',
      title: snapshot.name,
      state: 'snapshot' as const,
      ...readTextMaterialPage(text, { offset: input.offset, limit: input.limit, maxBytes: TEXT_MATERIAL_READ_MAX_BYTES, maxJsonBytes: TEXT_MATERIAL_READ_MAX_BYTES }),
    }
  }

  resolveInputAttachment(attachmentId: string, sourceMessageId: string) {
    const { scope } = this.#capture()
    const page = this.options.references.attachmentSnapshots(scope, {
      attachmentId,
      sourceMessageId,
      includeBinary: true,
      selection: this.#attachmentSelection(scope),
      limit: 2,
    })
    const match = page.items[0]
    return page.total === 1 && match ? { sourceMessageId: match.sourceMessageId, referenceId: match.referenceId } : undefined
  }

  #requireAttachment(scope: SessionReferenceScope, input: { sourceMessageId: string, referenceId: string, archiveOnly?: boolean }) {
    const matches = this.#attachmentSnapshots(scope, { ...input, limit: 2 })
    if (matches.total !== 1 || matches.items.length !== 1)
      throw new Error('REFERENCE_NOT_AUTHORIZED')
    return matches.items[0]!
  }

  #attachmentSnapshots(scope: SessionReferenceScope, input: { sourceMessageId?: string, referenceId?: string, offset?: number, limit?: number, archiveOnly?: boolean } = {}) {
    if (!this.options.attachments)
      return { items: [], total: 0 }
    const includeBinary = !!this.options.linuxWorkspace
    const selection = this.#attachmentSelection(scope)
    const includeDesktop = includeBinary && !!this.options.linuxSessionWorkspace
    const page = this.options.references.attachmentSnapshots(scope, { ...input, includeBinary, includeDesktop, selection })
    const items = page.items.flatMap((snapshot): Array<typeof snapshot & {
      record: { name: string, sizeBytes: number, mimeType: string }
      location: string
    }> => {
      if (snapshot.desktop) {
        const record = snapshot.desktop.localReference
        return [{ ...snapshot, record, location: record.path }]
      }
      try {
        const record = this.options.attachments!.getInputMetadata([snapshot.attachmentId], scope.conversationId)[0]
        return record ? [{ ...snapshot, record, location: record.storedPath }] : []
      }
      catch { return [] }
    })
    return { items, total: page.total }
  }

  #attachmentSelection(scope: SessionReferenceScope) {
    const { executions } = this.options
    const runId = this.options.getRunId()
    const current = runId ? executions?.find(runId) : null
    if (!current || !executions || current.run.id !== runId || current.run.conversationId !== scope.conversationId
      || current.run.branchId !== scope.branchId || current.run.status !== 'running' || current.cancelRequestedAt || current.phase === 'closing' || current.phase === 'closed') {
      throw new Error('REFERENCE_SCOPE_UNAVAILABLE')
    }
    if (current.run.executionKind === 'root')
      return undefined
    return { attachmentIds: executions.listAttachments(runId), messageIds: [...executions.attachmentMessages(current)] }
  }

  #capture(signal?: AbortSignal) {
    this.options.signal.throwIfAborted()
    signal?.throwIfAborted()
    const runId = this.options.getRunId()
    const scope = runId ? this.options.references.activeScope(this.options.conversationId, runId) : null
    if (!runId || !scope)
      throw new Error('REFERENCE_SCOPE_UNAVAILABLE')
    return { runId, scope }
  }

  #assertCurrent(captured: { runId: string, scope: SessionReferenceScope }, signal?: AbortSignal) {
    const current = this.#capture(signal)
    if (current.runId !== captured.runId || current.scope.branchId !== captured.scope.branchId || current.scope.throughSequence !== captured.scope.throughSequence)
      throw new Error('REFERENCE_SCOPE_CHANGED')
  }
}

function referenceMetadata(snapshot: ReferenceSnapshot, linux: boolean) {
  return {
    referenceId: snapshot.quote.id,
    sourceMessageId: snapshot.sourceMessageId,
    kind: snapshot.kind,
    sourceKind: snapshot.kind === 'message' ? 'message' : snapshot.quote.source.kind,
    title: snapshot.kind === 'message' ? 'Conversation excerpt' : linux ? snapshot.quote.source.title.split(/[\\/]/).at(-1)! : snapshot.quote.source.title,
    textLength: snapshot.quote.text.length,
  }
}

function readableSourceMetadata(snapshot: ReferenceSnapshot) {
  const { text: _, ...metadata } = snapshot.kind === 'resource'
    ? resourceQuoteSnapshot(snapshot.quote)
    : { text: snapshot.quote.text, source: snapshot.quote.source }
  return new TextEncoder().encode(JSON.stringify(metadata)).byteLength <= 8192
    ? metadata
    : { source: undefined, element: undefined, sourceMetadataOmitted: true }
}
