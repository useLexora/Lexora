import type { ReadFileSnapshot } from '../agent/files/readFileSnapshot'
import type { ArtifactService } from '../artifacts/ArtifactService'
import type { AttachmentService } from '../attachments/AttachmentService'
import type { ConversationRecord } from '../storage/conversationRecord'
import type { ConversationRepository } from '../storage/conversationRepository'
import type { ConversationTreeRepository } from '../storage/conversationTreeRepository'
import type { SessionReferenceRepository } from '../storage/sessionReferenceRepository'
import type { SessionReferenceSource } from './sessionReferenceToolContract'
import { isUtf8 } from 'node:buffer'
import { decodeReadText, detectBinaryReadFormat } from '../agent/files/readFileContent'
import { historicalComposerSources } from '../attachments/historicalComposerSources'
import { detectReadingImageMime } from '../images/detectReadingImageMime'

import { createSessionQuery, readSessionText, sessionMessageReferences, sessionMessageText } from './sessionReferenceText'

export interface SessionReferenceServices {
  conversations: Pick<ConversationRepository, 'findById' | 'findMessageById' | 'findMessageIdAtOffset' | 'findMessageWindow' | 'listResourceMessages' | 'listMessagePage'>
  snapshotsOnly?: boolean
  attachments: Pick<AttachmentService, 'listForMessages'> & Partial<Pick<AttachmentService, 'readSnapshotBytes'>>
  artifacts: Pick<ArtifactService, 'resolveConversationArtifactLocations'> & Partial<Pick<ArtifactService, 'materializeConversationArtifact'>>
  publications: Pick<ConversationTreeRepository, 'findMessageAuthor' | 'listPublishedArtifactIds'>
  references: SessionReferenceRepository
}

interface SessionResource {
  source: Exclude<SessionReferenceSource, { kind: 'message' }>
  name: string
  kind: 'file' | 'directory'
  mimeType: string
  sizeBytes: number
  createdAt: string
  description: string | null
  storage: 'snapshot' | 'live'
  attachmentId?: string
  path: string
}

export class SessionReferenceService {
  readonly #services: SessionReferenceServices

  constructor(services: SessionReferenceServices) {
    this.#services = services
  }

  requireSession(sessionId: string): ConversationRecord & { activeBranchId: string } {
    const target = this.#services.conversations.findById(sessionId)
    if (!target || target.deletedAt !== null || !target.activeBranchId)
      throw new Error('SESSION_REFERENCE_UNAVAILABLE')
    return { ...target, activeBranchId: target.activeBranchId }
  }

  searchResources(target: ConversationRecord, input: { query?: string, resourceOffset?: number }) {
    const match = createSessionQuery(input.query)
    const resources = this.listResources(target).filter(resource => match([resource.name, resource.description, resource.storage === 'live' ? resource.path : null].filter(Boolean).join('\n')) >= 0)
    const offset = input.resourceOffset ?? 0
    const end = offset + 20
    return {
      resources: resources.slice(offset, end).map(({ path, attachmentId: _, ...resource }) => ({ ...resource, ...(resource.storage === 'live' ? { path } : {}) })),
      nextResourceOffset: end < resources.length ? end : null,
    }
  }

  readMessage(target: ConversationRecord, source: Extract<SessionReferenceSource, { kind: 'message' }>, input: { offset?: number, limit?: number }) {
    const branchId = this.requireCurrentBranch(target)
    const window = this.#services.conversations.findMessageWindow(target.id, branchId, source.messageId, { before: 2, after: 2 })
    if (!window)
      throw new Error('SESSION_REFERENCE_SOURCE_UNAVAILABLE')
    const { before, message, after } = window
    const failures = this.#services.references.listModelFailures(target.id, [...before, message, ...after])
    const neighbour = (item: typeof message) => ({
      source: { kind: 'message' as const, messageId: item.id },
      role: item.role,
      createdAt: item.createdAt,
      hostFailure: failures.get(item.id),
      excerpt: sessionMessageText(item.role, item.content, this.#services.snapshotsOnly).slice(0, 800),
      sessionReferences: sessionMessageReferences(item.role, item.content),
    })
    return {
      source,
      role: message.role,
      runId: message.runId,
      authorActorId: this.#services.publications.findMessageAuthor(target.id, branchId, message.id),
      createdAt: message.createdAt,
      hostFailure: failures.get(message.id),
      sessionReferences: sessionMessageReferences(message.role, message.content),
      ...readSessionText(sessionMessageText(message.role, message.content, this.#services.snapshotsOnly), input.offset, input.limit),
      before: before.map(neighbour),
      after: after.map(neighbour),
    }
  }

  resolveResource(target: ConversationRecord, source: Exclude<SessionReferenceSource, { kind: 'message' }>): SessionResource {
    const resource = this.listResources(target, source).find(candidate => sameSource(candidate.source, source))
    if (!resource)
      throw new Error('SESSION_REFERENCE_SOURCE_UNAVAILABLE')
    return resource
  }

  async readSnapshot(target: ConversationRecord, resource: SessionResource, signal?: AbortSignal): Promise<ReadFileSnapshot> {
    signal?.throwIfAborted()
    if (!this.#services.snapshotsOnly || resource.storage !== 'snapshot' || resource.kind !== 'file')
      throw new Error('SESSION_REFERENCE_SOURCE_UNAVAILABLE')
    const { artifacts, attachments } = this.#services
    try {
      const output = resource.source.kind === 'artifact'
        ? await artifacts.materializeConversationArtifact?.(target.id, resource.source.artifactId)
        : undefined
      if (output && (resource.source.kind !== 'artifact' || output.resource.id !== resource.source.artifactId || output.resource.conversationId !== target.id || output.resource.kind !== 'file'))
        throw new Error('SESSION_REFERENCE_SOURCE_CHANGED')
      const bytes = output?.bytes ?? (resource.attachmentId ? await attachments.readSnapshotBytes?.(resource.attachmentId, target.id, signal) : undefined)
      signal?.throwIfAborted()
      if (!bytes || bytes.byteLength !== resource.sizeBytes)
        throw new Error('SESSION_REFERENCE_SOURCE_CHANGED')
      const format = detectBinaryReadFormat(bytes)
      if (format)
        return { kind: 'omitted', format, sizeBytes: bytes.byteLength }
      const mimeType = detectReadingImageMime(bytes)
      if (mimeType)
        return { kind: 'image', bytes, mimeType }
      const utf16 = (bytes[0] === 0xFF && bytes[1] === 0xFE) || (bytes[0] === 0xFE && bytes[1] === 0xFF)
      if (!utf16 && (!isUtf8(bytes) || bytes.includes(0)))
        return { kind: 'omitted', format: resource.mimeType, sizeBytes: bytes.byteLength }
      return { kind: 'text', text: decodeReadText(bytes) }
    }
    catch {
      signal?.throwIfAborted()
      throw new Error('SESSION_REFERENCE_SOURCE_UNAVAILABLE')
    }
  }

  private requireCurrentBranch(target: ConversationRecord) {
    const { activeBranchId } = this.requireSession(target.id)
    if (activeBranchId !== target.activeBranchId)
      throw new Error('SESSION_REFERENCE_UNAVAILABLE')
    return activeBranchId
  }

  private listResources(target: ConversationRecord, requested?: SessionResource['source']): SessionResource[] {
    const branchId = this.requireCurrentBranch(target)
    const { snapshotsOnly, conversations } = this.#services
    const resources: SessionResource[] = []
    if (requested?.kind !== 'artifact') {
      const history = requested
        ? [conversations.findMessageById(requested.messageId, { conversationId: target.id, branchId })].filter(item => item !== null)
        : conversations.listResourceMessages(target.id, branchId)
      const attachments = this.#services.attachments.listForMessages(target.id, history.map(message => message.id))
      for (const { message, candidates } of historicalComposerSources(history, attachments, target.id, branchId)) {
        const description = sessionMessageText(message.role, message.content, snapshotsOnly).slice(0, 400) || null
        for (const { option, attachmentId, attachment } of candidates) {
          const origin = option.source
          if (!('messageId' in origin) || option.sizeBytes === null)
            continue
          if ((attachmentId || snapshotsOnly) && attachment?.messageId !== message.id)
            continue
          const path = attachment?.storedPath ?? option.path
          if (!path)
            continue
          resources.push({
            source: 'resourceId' in origin
              ? { kind: 'resource', messageId: origin.messageId, resourceId: origin.resourceId }
              : { kind: 'attachment', messageId: origin.messageId, attachmentId: origin.attachmentId },
            attachmentId,
            name: attachment?.name ?? option.name,
            kind: attachment ? 'file' : option.kind ?? 'file',
            mimeType: attachment?.mimeType ?? option.mimeType,
            sizeBytes: attachment?.sizeBytes ?? option.sizeBytes,
            createdAt: message.createdAt,
            description,
            storage: attachment ? 'snapshot' : 'live',
            path,
          })
        }
      }
    }
    if (requested && requested.kind !== 'artifact')
      return resources
    const published = this.#services.publications.listPublishedArtifactIds(target.id, branchId)
    const ids = requested ? published.filter(id => id === requested.artifactId) : published
    const locations = this.#services.artifacts.resolveConversationArtifactLocations(target.id, ids)
    for (const [index, location] of locations.entries()) {
      const artifactId = ids[index]!
      const artifact = location.resource
      if (snapshotsOnly && (!location.linuxSnapshot || artifact.kind !== 'file' || artifact.conversationId !== target.id || artifact.id !== artifactId))
        continue
      resources.push({
        source: { kind: 'artifact', artifactId },
        name: artifact.name,
        kind: artifact.kind,
        mimeType: artifact.mimeType,
        sizeBytes: artifact.sizeBytes,
        createdAt: artifact.updatedAt,
        description: snapshotsOnly ? null : artifact.relativePath,
        storage: snapshotsOnly ? 'snapshot' : 'live',
        path: location.canonicalPath,
      })
    }
    return resources.toSorted((a, b) => b.createdAt.localeCompare(a.createdAt) || JSON.stringify(a.source).localeCompare(JSON.stringify(b.source)))
  }
}

export function sameSource(left: SessionReferenceSource, right: SessionReferenceSource): boolean {
  if (left.kind !== right.kind)
    return false
  switch (left.kind) {
    case 'artifact': return right.kind === 'artifact' && left.artifactId === right.artifactId
    case 'attachment': return right.kind === 'attachment' && left.messageId === right.messageId && left.attachmentId === right.attachmentId
    case 'resource': return right.kind === 'resource' && left.messageId === right.messageId && left.resourceId === right.resourceId
    case 'message': return right.kind === 'message' && left.messageId === right.messageId
  }
}
