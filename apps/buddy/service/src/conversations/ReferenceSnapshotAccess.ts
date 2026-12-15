import type { Static } from 'typebox'
import type { BuddyCapabilityContext } from '../agent/extensions/BuddyCapability'
import type { AttachmentService } from '../attachments/AttachmentService'
import type { ConversationTreeRepository } from '../storage/conversationTreeRepository'
import type { ExecutionRepository } from '../storage/executionRepository'
import type { ExtensionReferenceRepository, ReferenceSnapshot } from '../storage/extensionReferenceRepository'
import type { SessionReferenceScope } from '../storage/sessionReferenceRepository'
import type { referenceListParameters, referenceReadParameters } from './referenceSnapshotToolContract'
import { isTextAttachmentMimeType } from '../../../shared/conversation/attachmentPolicy'
import { resourceQuoteSnapshot } from '../../../shared/conversation/buddyResourceQuoteText'
import { readTextMaterialPage, TEXT_MATERIAL_READ_MAX_BYTES } from '../../../shared/conversation/textMaterialRead'

export interface ReferenceSnapshotAccessOptions extends Pick<BuddyCapabilityContext, 'linuxWorkspace'> {
  conversationId: string
  getRunId: () => string | undefined
  references: ExtensionReferenceRepository
  executions?: Pick<ExecutionRepository, 'find' | 'listAttachments'>
  publications?: Pick<ConversationTreeRepository, 'getPublicSnapshot' | 'listPublications'>
  attachments?: Pick<AttachmentService, 'getInputMetadata' | 'readText'> & Partial<Pick<AttachmentService, 'readSnapshotBytes'>>
  signal: AbortSignal
}

export class ReferenceSnapshotAccess {
  readonly options: ReferenceSnapshotAccessOptions

  constructor(options: ReferenceSnapshotAccessOptions) {
    this.options = options
  }

  available(attachmentsOnly = false): boolean {
    try {
      const { scope } = this.#capture()
      return (!attachmentsOnly && this.options.references.snapshots(scope, { offset: 0, limit: 1 }).items.length > 0)
        || this.#attachmentSnapshots(scope, { limit: 1 }).total > 0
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
          sourceKind: 'attachment',
          title: snapshot.record.name,
          sizeBytes: snapshot.record.sizeBytes,
          ...this.options.linuxWorkspace ? { mimeType: snapshot.record.mimeType, textReadable: isTextAttachmentMimeType(snapshot.record.mimeType) } : {},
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
    this.bindAttachment(input, signal, true)
  }

  bindAttachment(input: { sourceMessageId: string, referenceId: string }, signal?: AbortSignal, textOnly = false) {
    const captured = this.#capture(signal)
    const identity = { sourceMessageId: input.sourceMessageId, referenceId: input.referenceId }
    const snapshot = this.#requireAttachment(captured.scope, identity)
    if (textOnly && !isTextAttachmentMimeType(snapshot.record.mimeType))
      throw new Error('REFERENCE_NOT_TEXT')
    return {
      ...identity,
      attachmentId: snapshot.attachmentId,
      name: snapshot.record.name,
      sizeBytes: snapshot.record.sizeBytes,
      assertCurrent: (signal?: AbortSignal) => {
        this.#assertCurrent(captured, signal)
        const current = this.#requireAttachment(captured.scope, identity)
        if (current.attachmentId !== snapshot.attachmentId || current.record.storedPath !== snapshot.record.storedPath || current.record.sizeBytes !== snapshot.record.sizeBytes)
          throw new Error('REFERENCE_SCOPE_CHANGED')
      },
    }
  }

  async readMaterial(input: Static<typeof referenceReadParameters>, signal?: AbortSignal) {
    if (input.kind !== 'attachment')
      return this.read(input, signal)
    const snapshot = this.bindAttachment(input, signal, true)
    const text = await this.options.attachments!.readText(snapshot.attachmentId, null, this.options.conversationId)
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

  #requireAttachment(scope: SessionReferenceScope, input: { sourceMessageId: string, referenceId: string }) {
    const matches = this.#attachmentSnapshots(scope, { sourceMessageId: input.sourceMessageId, referenceId: input.referenceId, limit: 2 })
    if (matches.total !== 1 || matches.items.length !== 1)
      throw new Error('REFERENCE_NOT_AUTHORIZED')
    return matches.items[0]!
  }

  #attachmentSnapshots(scope: SessionReferenceScope, input: { sourceMessageId?: string, referenceId?: string, offset?: number, limit?: number } = {}) {
    if (!this.options.attachments)
      return { items: [], total: 0 }
    const includeBinary = !!this.options.linuxWorkspace
    const selection = includeBinary ? this.#linuxAttachmentSelection(scope) : undefined
    const page = this.options.references.attachmentSnapshots(scope, { ...input, includeBinary, selection })
    const items = page.items.flatMap((snapshot) => {
      try {
        const record = this.options.attachments!.getInputMetadata([snapshot.attachmentId], scope.conversationId)[0]
        return record && (includeBinary || isTextAttachmentMimeType(record.mimeType)) ? [{ ...snapshot, record }] : []
      }
      catch { return [] }
    })
    return { items, total: page.total }
  }

  #linuxAttachmentSelection(scope: SessionReferenceScope) {
    const { executions, publications } = this.options
    const runId = this.options.getRunId()
    const current = runId ? executions?.find(runId) : null
    if (!current || !executions || !publications || current.run.id !== runId || current.run.conversationId !== scope.conversationId
      || current.run.branchId !== scope.branchId || current.run.status !== 'running' || current.cancelRequestedAt || current.phase === 'closing' || current.phase === 'closed') {
      throw new Error('REFERENCE_SCOPE_UNAVAILABLE')
    }
    if (current.run.executionKind === 'root')
      return undefined
    const visited = new Set<string>()
    const messageIds = new Set<string>()
    let attempt = current
    while (true) {
      visited.add(attempt.run.id)
      const selected = attempt.work.contextMode === 'isolated' ? new Set(attempt.work.contextSourceIds) : null
      if (!selected || selected.size) {
        const boundary = publications.getPublicSnapshot(attempt.run.id)
        for (const material of publications.listPublications(scope.conversationId, scope.branchId, boundary)) {
          if (material.kind === 'message' && material.role === 'user' && (!selected || selected.has(material.sourceId)))
            messageIds.add(material.messageId)
        }
      }
      if (!attempt.work.previousRunId)
        break
      const previous = executions.find(attempt.work.previousRunId)
      if (!previous || visited.has(previous.run.id) || previous.run.conversationId !== scope.conversationId || previous.run.branchId !== scope.branchId
        || previous.run.threadId !== current.run.threadId || previous.work.workId !== current.work.workId) {
        throw new Error('REFERENCE_SCOPE_UNAVAILABLE')
      }
      attempt = previous
    }
    return { attachmentIds: executions.listAttachments(runId), messageIds: [...messageIds] }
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
