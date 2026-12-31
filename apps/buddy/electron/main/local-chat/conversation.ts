import type { LocalTurnStart } from '../../../shared/conversation/chatApi'
import type { LocalChatIpcContext } from './registrar'
import { chatRequestSchemas, chatRpc } from '../../../shared/conversation/chatApi'
import { chatQueueRpc } from '../../../shared/conversation/chatQueueApi'
import { contextRequestSchemas, contextRpc } from '../../../shared/conversation/contextApi'
import { conversationRequestSchemas, conversationsRpc } from '../../../shared/conversation/conversationApi'
import { conversationArchiveRpc } from '../../../shared/conversation/conversationArchiveApi'
import { conversationHistoryRpc } from '../../../shared/conversation/conversationHistoryApi'
import { conversationTreeRpc } from '../../../shared/conversation/conversationTree'
import { historySearchRpc } from '../../../shared/conversation/historySearchApi'
import { LOCAL_WORKSPACE_STATE_KEY, workspaceRequestSchemas, workspaceStateRpc } from '../../../shared/conversation/workspaceApi'
import { readRunEventWindow } from '../../../shared/runs/readRunEventWindow'
import { runsRequestSchemas, runsRpc } from '../../../shared/runs/runApi'
import { productRecoveryTargetSchema } from '../../../shared/runtime/productRecovery'
import { LOCAL_CHAT_IPC_CHANNELS } from '../../shared/localChatApi'

export function registerConversationIpc(context: LocalChatIpcContext): void {
  const { handle, request } = context
  // Only Desktop submissions need a local journal handoff; the Core response stays unchanged.
  const handoff = { recoveryId: productRecoveryTargetSchema.shape.id.optional() }
  const turn = chatRpc.startTurn.response.extend(handoff)
  const enqueue = { ...chatQueueRpc.enqueue, response: chatQueueRpc.enqueue.response.extend(handoff) }
  handle(LOCAL_CHAT_IPC_CHANNELS.chatQueueEnqueue, (_event, input) => request(enqueue, enqueue.input.parse(input)))
  handle(LOCAL_CHAT_IPC_CHANNELS.chatQueueList, (_event, input) => request(chatQueueRpc.list, chatQueueRpc.list.input.parse(input)))
  handle(LOCAL_CHAT_IPC_CHANNELS.chatQueueCancel, (_event, input) => request(chatQueueRpc.cancel, chatQueueRpc.cancel.input.parse(input)))
  handle(LOCAL_CHAT_IPC_CHANNELS.chatQueueSteer, (_event, input) => request(chatQueueRpc.steer, chatQueueRpc.steer.input.parse(input)))

  handle(LOCAL_CHAT_IPC_CHANNELS.contextUsageSnapshot, (_event, input) => request(contextRpc.usageSnapshot, contextRequestSchemas.contextUsageSnapshot.parse(input)))

  handle(LOCAL_CHAT_IPC_CHANNELS.workspaceStateRead, () => request(workspaceStateRpc.read, { key: LOCAL_WORKSPACE_STATE_KEY }))

  handle(LOCAL_CHAT_IPC_CHANNELS.workspaceStateWrite, (_event, input) => {
    const { value } = workspaceRequestSchemas.workspaceValue.parse(input)
    return request(workspaceStateRpc.write, { key: LOCAL_WORKSPACE_STATE_KEY, value })
  })

  const readEventPage = (input: unknown) =>
    request(runsRpc.readEventPage, runsRpc.readEventPage.input.parse(input))
  handle(LOCAL_CHAT_IPC_CHANNELS.conversationsReadEventPage, (_event, input) => readEventPage(input))
  handle(LOCAL_CHAT_IPC_CHANNELS.conversationsGetNodeDetail, async (_event, input) => {
    const target = conversationTreeRpc.detail.input.parse(input)
    if (target.kind === 'question')
      return request(conversationTreeRpc.detail, target)
    for (let attempt = 0; attempt < 2; attempt++) {
      const page = await request(conversationTreeRpc.detail, { ...target, eventView: 'paged' })
      const window = page.eventWindows?.[0]
      if (!window)
        return page
      const runEvents = await readRunEventWindow(readEventPage, { conversationId: target.conversationId, runId: target.runId, throughSequence: window.throughSequence, afterSequence: 0 })
      if (runEvents.length === window.count)
        return { ...page, runEvents }
    }
    throw Object.assign(new Error('SOURCE_CHANGED'), { code: 'SOURCE_CHANGED' })
  })

  handle(LOCAL_CHAT_IPC_CHANNELS.conversationsGetTree, (_event, input) => request(conversationTreeRpc.get, conversationTreeRpc.get.input.parse(input)))

  handle(LOCAL_CHAT_IPC_CHANNELS.conversationsList, (_event, input) => request(conversationsRpc.list, conversationRequestSchemas.list.parse(input)))
  handle(LOCAL_CHAT_IPC_CHANNELS.conversationsSearchHistory, (_event, input) => request(historySearchRpc, historySearchRpc.input.parse(input)))
  handle(LOCAL_CHAT_IPC_CHANNELS.conversationsListHistory, (_event, input) => request(conversationHistoryRpc.listHistory, conversationHistoryRpc.listHistory.input.parse(input)))
  handle(LOCAL_CHAT_IPC_CHANNELS.conversationsGetHistoryEntries, (_event, input) => request(conversationHistoryRpc.getHistoryEntries, conversationHistoryRpc.getHistoryEntries.input.parse(input)))

  handle(LOCAL_CHAT_IPC_CHANNELS.conversationsGet, (_event, input) => request(conversationsRpc.get, conversationRequestSchemas.conversationId.parse(input)))
  handle(LOCAL_CHAT_IPC_CHANNELS.conversationsGetModelControls, (_event, input) => request(conversationsRpc.getModelControls, conversationRequestSchemas.modelControls.parse(input)))

  handle(LOCAL_CHAT_IPC_CHANNELS.conversationsArchive, (_event, input) => request(conversationArchiveRpc.archive, conversationArchiveRpc.archive.input.parse(input)))
  handle(LOCAL_CHAT_IPC_CHANNELS.conversationsRestoreArchive, (_event, input) => request(conversationArchiveRpc.restoreArchive, conversationArchiveRpc.restoreArchive.input.parse(input)))
  handle(LOCAL_CHAT_IPC_CHANNELS.conversationsDeleteArchived, (_event, input) => request(conversationArchiveRpc.deleteArchived, conversationArchiveRpc.deleteArchived.input.parse(input)))
  handle(LOCAL_CHAT_IPC_CHANNELS.conversationsListArchived, (_event, input) => request(conversationArchiveRpc.listArchived, conversationArchiveRpc.listArchived.input.parse(input)))
  handle(LOCAL_CHAT_IPC_CHANNELS.conversationsGetArchivePolicy, () => request(conversationArchiveRpc.getArchivePolicy, {}))
  handle(LOCAL_CHAT_IPC_CHANNELS.conversationsSetArchivePolicy, (_event, input) => request(conversationArchiveRpc.setArchivePolicy, conversationArchiveRpc.setArchivePolicy.input.parse(input)))

  handle(LOCAL_CHAT_IPC_CHANNELS.conversationsDelete, (_event, input) => request(conversationsRpc.delete, conversationsRpc.delete.input.parse(input)))

  handle(LOCAL_CHAT_IPC_CHANNELS.conversationsForkBranch, (_event, input) => request(conversationsRpc.forkBranch, conversationsRpc.forkBranch.input.parse(input)))

  handle(LOCAL_CHAT_IPC_CHANNELS.conversationsActivateBranch, (_event, input) => request(conversationsRpc.activateBranch, conversationRequestSchemas.conversationBranchActivation.parse(input)))

  handle(LOCAL_CHAT_IPC_CHANNELS.conversationsListBranches, (_event, input) => request(conversationsRpc.listBranches, conversationRequestSchemas.conversationId.parse(input)))

  handle(LOCAL_CHAT_IPC_CHANNELS.conversationsListMessages, (_event, input) => request(conversationsRpc.listMessages, conversationRequestSchemas.conversationMessages.parse(input)))

  handle(LOCAL_CHAT_IPC_CHANNELS.conversationsRename, (_event, input) => request(conversationsRpc.rename, conversationRequestSchemas.conversationRename.parse(input)))

  handle(LOCAL_CHAT_IPC_CHANNELS.conversationsSetPermissionSettings, (_event, input) => request(conversationsRpc.setPermissionSettings, conversationRequestSchemas.conversationPermissionSettings.parse(input)))

  handle(LOCAL_CHAT_IPC_CHANNELS.conversationsListMembers, (_event, input) => request(conversationsRpc.listMembers, conversationsRpc.listMembers.input.parse(input)))
  handle(LOCAL_CHAT_IPC_CHANNELS.conversationsAddMember, (_event, input) => request(conversationsRpc.addMember, conversationsRpc.addMember.input.parse(input)))
  handle(LOCAL_CHAT_IPC_CHANNELS.conversationsRemoveMember, (_event, input) => request(conversationsRpc.removeMember, conversationsRpc.removeMember.input.parse(input)))

  handle(LOCAL_CHAT_IPC_CHANNELS.conversationsSetBuddy, (_event, input) => request(conversationsRpc.setBuddy, conversationRequestSchemas.conversationBuddy.parse(input)))

  handle(LOCAL_CHAT_IPC_CHANNELS.conversationsMoveToSpace, (_event, input) => request(conversationsRpc.moveToSpace, conversationRequestSchemas.conversationMoveToSpace.parse(input)))

  handle(LOCAL_CHAT_IPC_CHANNELS.conversationsSetModelSelection, (_event, input) => request(conversationsRpc.setModelSelection, conversationRequestSchemas.conversationModelSelection.parse(input)))

  handle(LOCAL_CHAT_IPC_CHANNELS.conversationsListOutline, (_event, input) => request(conversationsRpc.listOutline, conversationsRpc.listOutline.input.parse(input)))
  handle(LOCAL_CHAT_IPC_CHANNELS.conversationsListTimeline, (_event, input) => request(conversationsRpc.listTimeline, conversationRequestSchemas.conversationTimeline.parse(input)))

  function adoptDraft(turn: LocalTurnStart) {
    if (turn.draftReceipt)
      context.options.adoptDraftTerminals?.(turn.draftReceipt.draftId, turn.conversationId)
    return turn
  }
  handle(LOCAL_CHAT_IPC_CHANNELS.chatStartTurn, (_event, input) => request({ ...chatRpc.startTurn, response: turn }, chatRequestSchemas.startTurn.parse(input)).then(adoptDraft))

  handle(LOCAL_CHAT_IPC_CHANNELS.chatEditUserMessage, (_event, input) => request({ ...chatRpc.editUserMessage, response: turn }, chatRequestSchemas.editUserMessage.parse(input)))

  handle(LOCAL_CHAT_IPC_CHANNELS.chatExecuteCommand, (_event, input) => request({ ...chatRpc.executeCommand, response: turn }, chatRequestSchemas.chatCommand.parse(input)).then(adoptDraft))

  handle(LOCAL_CHAT_IPC_CHANNELS.chatRegenerateAssistant, (_event, input) => request(chatRpc.regenerateAssistant, chatRequestSchemas.regenerateAssistant.parse(input)))

  handle(LOCAL_CHAT_IPC_CHANNELS.chatCancel, (_event, input) => request(chatRpc.cancel, runsRequestSchemas.cancel.parse(input)))
}
