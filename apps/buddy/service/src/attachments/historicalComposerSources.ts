import type { BuddyComposerSourceOption } from '../../../shared/conversation/composerResource'
import type { AttachmentRecord } from '../storage/attachmentRepository'
import type { MessageRecord } from '../storage/conversationHistoryRepository'
import { isAttachmentImageMimeType } from '../../../shared/conversation/attachmentFormats'
import { getBuddyUserContentResourceIds, readBuddyUserMessageContent } from '../../../shared/conversation/buddyUserContent'
import { getChatImageLabels } from '../../../shared/conversation/imageLabels'

interface HistoricalSource {
  option: BuddyComposerSourceOption
  attachmentId?: string
  attachment?: AttachmentRecord
}

export function* historicalComposerSources(messages: readonly (MessageRecord & { messageNumber?: number })[], attachments: readonly AttachmentRecord[], conversationId: string, branchId: string, spaceId: string | null = null) {
  const byMessage = new Map<string, Map<string, AttachmentRecord>>()
  for (const attachment of attachments) {
    if (!attachment.messageId)
      continue
    let group = byMessage.get(attachment.messageId)
    if (!group) {
      group = new Map()
      byMessage.set(attachment.messageId, group)
    }
    group.set(attachment.id, attachment)
  }
  for (const message of messages) {
    if (message.role !== 'user')
      continue
    const content = readBuddyUserMessageContent(message.content)
    const messageAttachments = byMessage.get(message.id)
    const snapshots = new Map(content?.resourceSnapshots.map(snapshot => [snapshot.resourceId, snapshot]))
    const ordered = content ? getBuddyUserContentResourceIds(content.userContent) : [...(messageAttachments?.keys() ?? [])]
    const candidates = ordered.flatMap((id): Array<HistoricalSource & { id: string }> => {
      const snapshot = snapshots.get(id)
      const attachmentId = snapshot ? snapshot.attachmentId : id
      const attachment = messageAttachments?.get(attachmentId ?? id)
      const reference = snapshot?.workspaceReference?.target.spaceId === spaceId ? snapshot.workspaceReference : snapshot?.localReference
      const metadata = reference ?? attachment
      if (!metadata)
        return []
      return [{ id, attachmentId, attachment: attachmentId ? attachment : undefined, option: {
        category: 'history',
        description: null,
        name: metadata.name,
        mimeType: metadata.mimeType,
        sizeBytes: metadata.sizeBytes,
        label: metadata.name,
        nameSource: attachment?.nameSource,
        history: message.messageNumber ? { messageNumber: message.messageNumber, createdAt: message.createdAt } : undefined,
        path: snapshot?.desktopVersion ? null : reference?.path ?? null,
        kind: reference?.kind ?? 'file',
        source: snapshot ? { branchId, conversationId, messageId: message.id, resourceId: id } : { branchId, conversationId, messageId: message.id, attachmentId: id },
      } }]
    })
    const labels = getChatImageLabels(candidates.map(({ id, option }) => ({ resourceId: id, kind: isAttachmentImageMimeType(option.mimeType) ? 'image' : 'file', nameSource: option.nameSource })))
    for (const { id, option } of candidates)
      option.label = labels.get(id) ?? option.label
    if (candidates.length)
      yield { message, candidates }
  }
}
