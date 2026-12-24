import type { LocalAttachment } from '../../../shared/conversation/attachmentApi'
import type { AttachmentRecord, AttachmentRepository } from '../storage/attachmentRepository'
import { getAttachmentKind } from '../../../shared/conversation/attachmentPolicy'
import { readBuddyUserMessageContent } from '../../../shared/conversation/buddyUserContent'

export function toPublicAttachment(record: AttachmentRecord): LocalAttachment {
  return {
    attachmentId: record.id,
    kind: getAttachmentKind(record.mimeType),
    mimeType: record.mimeType,
    name: record.name,
    nameSource: record.nameSource,
    previewUrl: null,
    sizeBytes: record.sizeBytes,
  }
}

export function withMessageAttachments<
  Item extends { content?: unknown, kind?: string },
>(items: readonly Item[], conversationId: string, source: Pick<AttachmentRepository, 'listForConversationByIds'>) {
  const references = items.map(item => item.kind && item.kind !== 'message' ? null : readMessageAttachmentIds(item.content))
  const ids = references.flatMap(reference => reference ?? [])
  const readAttachments = createAttachmentIdReader(source.listForConversationByIds(conversationId, ids))
  return items.map((item, index) => {
    const reference = references[index]
    return reference ? { ...item, attachments: readAttachments(reference) } : item
  })
}

export function createMessageAttachmentReader(attachments: readonly AttachmentRecord[]) {
  const readAttachments = createAttachmentIdReader(attachments)
  return (content: unknown) => readAttachments(readMessageAttachmentIds(content))
}

function createAttachmentIdReader(attachments: readonly AttachmentRecord[]) {
  const byId = new Map(attachments.map(record => [record.id, record]))
  return (ids: readonly string[]) => ids.flatMap((id) => {
    const attachment = byId.get(id)
    return attachment ? [toPublicAttachment(attachment)] : []
  })
}

export function readMessageAttachmentIds(content: unknown): string[] {
  const structured = readBuddyUserMessageContent(content)
  if (structured)
    return structured.resourceSnapshots.flatMap(snapshot => snapshot.attachmentId ? [snapshot.attachmentId] : [])
  if (!content || typeof content !== 'object' || Array.isArray(content))
    return []
  const attachmentIds = (content as Record<string, unknown>).attachmentIds
  return Array.isArray(attachmentIds)
    ? attachmentIds.filter((id): id is string => typeof id === 'string')
    : []
}
