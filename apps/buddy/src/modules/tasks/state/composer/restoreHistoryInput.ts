import type { LocalChatApi } from '@buddy-electron/shared/localChatApi'
import type { BuddyUserContentV1 } from '@buddy-shared/conversation/buddyUserContent'
import type { BuddyComposerDraftScope } from '@buddy-shared/conversation/composerDraft'
import type { BuddyComposerSource } from '@buddy-shared/conversation/composerResource'
import type { ChatHistoryClipboardSource } from '../../model/transcript/chatUserClipboard'
import { createBuddyUserContent, getBuddyUserContentActorReferences, readBuddyUserMessageContent } from '@buddy-shared/conversation/buddyUserContent'
import { getChatMessageText } from '../../model/transcript/chatMessageContent'

export type RestoreHistoryInput = (source: ChatHistoryClipboardSource, isCurrent: () => boolean) => Promise<BuddyUserContentV1 | null>

export function createHistoryInputRestorer(options: {
  scope: () => BuddyComposerDraftScope
  draftId: () => string
  memberIds: () => readonly string[]
  conversations: Pick<LocalChatApi['conversations'], 'getNodeDetail' | 'get'>
  selectSource: (source: BuddyComposerSource, draftId: string, pending: readonly string[]) => Promise<string | null>
}): RestoreHistoryInput {
  return async (source, isCurrent) => {
    const scope = options.scope()
    if (!('conversationId' in scope) || scope.conversationId !== source.conversationId || !isCurrent())
      return null
    const { conversationId, branchId } = scope
    const draftId = options.draftId()
    const origin = { conversationId, branchId, messageId: source.messageId }
    const detail = await options.conversations.getNodeDetail({ kind: 'question', ...origin })
    const message = detail.items.find(item => item.kind === 'message' && item.id === origin.messageId)
    if (!isCurrent() || message?.kind !== 'message' || message.role !== 'user' || message.conversationId !== conversationId)
      return null

    const structured = readBuddyUserMessageContent(message.content)
    const content = structured?.userContent ?? createBuddyUserContent(getChatMessageText(message))
    const actors = options.memberIds()
    if (getBuddyUserContentActorReferences(content).some(actor => !actors.includes(actor.actorId)))
      return null
    const sessions = await Promise.all((content.sessionReferences ?? []).map(reference => options.conversations.get(reference.id)))
    if (sessions.some(session => session.deletedAt))
      return null

    const snapshots = structured?.resourceSnapshots ?? []
    const attached = new Set(snapshots.map(item => item.attachmentId))
    const sources = [
      ...snapshots.map(({ resourceId }) => ({ ...origin, resourceId })),
      ...message.attachments.filter(item => !attached.has(item.attachmentId)).map(({ attachmentId }) => ({ ...origin, attachmentId })),
    ]
    const ids = new Map<string, string>()
    const extraPanel: string[] = []
    for (const source of sources) {
      if (!isCurrent())
        return null
      const id = await options.selectSource(source, draftId, [...ids.values(), ...extraPanel])
      if (!id)
        return null
      if ('resourceId' in source)
        ids.set(source.resourceId, id)
      else extraPanel.push(id)
    }
    if (!isCurrent())
      return null
    const restored = remapUserContentResources(content, ids)
    return { ...restored, panelResourceIds: [...new Set([...restored.panelResourceIds, ...extraPanel])] }
  }
}

export function remapUserContentResources(content: BuddyUserContentV1, ids: ReadonlyMap<string, string>): BuddyUserContentV1 {
  return {
    ...content,
    body: content.body.map(paragraph => ({
      ...paragraph,
      content: paragraph.content.map(node => node.type === 'resource_ref' ? { ...node, resourceId: ids.get(node.resourceId)! } : node),
    })),
    panelResourceIds: [...new Set(content.panelResourceIds.map(id => ids.get(id)!))],
  }
}
