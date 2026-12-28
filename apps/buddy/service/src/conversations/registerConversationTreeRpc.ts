import type { DatabaseSync } from 'node:sqlite'
import type { ConversationRepository } from '../storage/conversationRepository'
import type { RunRepository } from '../storage/runRepository'
import type { RegisterConversationRpcOptions } from './registerConversationRpc'
import { conversationTreeRpc } from '../../../shared/conversation/conversationTree'
import { toPublicRunEvent } from '../../../shared/runs/publicRunEvent'
import { readMessageAttachmentIds, withMessageAttachments } from '../attachments/publicAttachment'
import { BuddyServiceError, registerRuntimeRequest } from '../rpc/runtimeRequest'
import { toPublicRun } from '../runs/publicRun'
import { createConversationTreeReader } from '../storage/conversationTreeRepository'
import { projectConversationTree } from './projectConversationTree'
import { projectRunOutputs } from './projectRunOutputs'

import { readTimelineEventSnapshot } from './timelineEventSnapshot'

export function registerConversationTreeRpc(options: Pick<RegisterConversationRpcOptions, 'artifacts' | 'attachments' | 'changes' | 'eventLog' | 'rpc' | 'runInputs'> & {
  database: DatabaseSync
  conversations: Pick<ConversationRepository, 'findById' | 'listBranches' | 'findMessageById'>
  runs: Pick<RunRepository, 'findById'>
}) {
  const repository = createConversationTreeReader(options.database)
  function requireConversation(conversationId: string) {
    const conversation = options.conversations.findById(conversationId)
    if (!conversation || conversation.deletedAt)
      throw new BuddyServiceError('VALIDATION_FAILED')
    return conversation
  }
  const disposers = [registerRuntimeRequest(options.rpc, conversationTreeRpc.get, ({ conversationId, branchId }) => {
    const conversation = requireConversation(conversationId)
    const branches = options.conversations.listBranches(conversationId)
    if (branchId !== undefined && !branches.some(branch => branch.id === branchId))
      throw new BuddyServiceError('VALIDATION_FAILED')
    const messages = repository.listMessages(conversationId)
    const attachmentIds = messages.flatMap(message => message.role === 'user' ? readMessageAttachmentIds(message.content) : [])
    return projectConversationTree({
      conversationId,
      activeBranchId: branchId ?? conversation.activeBranchId,
      branches,
      messages,
      runs: repository.listRuns(conversationId),
      toolCounts: repository.listToolCounts(conversationId),
      usageByRun: repository.listRunUsage(conversationId),
      attachments: options.attachments.listForConversationByIds(conversationId, attachmentIds),
      outputs: projectRunOutputs(repository.listOutputEvents(conversationId), ids => options.artifacts.listForConversation(conversationId, ids)),
    })
  }), registerRuntimeRequest(options.rpc, conversationTreeRpc.detail, async (input) => {
    requireConversation(input.conversationId)
    if (input.kind === 'question') {
      const message = options.conversations.findMessageById(input.messageId, input.branchId === undefined
        ? undefined
        : { conversationId: input.conversationId, branchId: input.branchId })
      if (!message || message.conversationId !== input.conversationId || message.role !== 'user')
        throw new BuddyServiceError('VALIDATION_FAILED')
      return {
        items: withMessageAttachments([{ ...message, kind: 'message' as const }], input.conversationId, options.attachments),
        runs: [],
        runEvents: [],
        outputs: [],
        changeSets: [],
        nextCursor: null,
      }
    }
    let run = options.runs.findById(input.runId)
    if (!run || run.conversationId !== input.conversationId || run.purpose === 'conversation.compaction')
      throw new BuddyServiceError('VALIDATION_FAILED')
    await options.eventLog.verifyRun(run.id, { metadataOnly: input.eventView === 'paged' })
    requireConversation(input.conversationId)
    run = options.runs.findById(input.runId)
    if (!run || run.conversationId !== input.conversationId || run.purpose === 'conversation.compaction')
      throw new BuddyServiceError('VALIDATION_FAILED')
    const snapshot = input.eventView === 'paged' ? readTimelineEventSnapshot(options.database, [run.id]) : null
    const events = snapshot ? [] : options.eventLog.listForRuns([run.id])
    const messages = repository.listRunMessages(input.conversationId, run.id).map(message => ({ ...message, kind: 'message' as const }))
    return {
      items: withMessageAttachments(messages, input.conversationId, options.attachments),
      runs: [toPublicRun(run, options.runInputs.listReasoningByRunIds([run.id]).get(run.id) ?? null)],
      ...(snapshot ? { eventWindows: snapshot.eventWindows } : {}),
      runEvents: events.map(toPublicRunEvent),
      outputs: projectRunOutputs(snapshot?.outputs ?? events, ids => options.artifacts.listForConversation(input.conversationId, ids)),
      changeSets: options.changes.listSummariesForRuns([run.id]),
      nextCursor: null,
    }
  })]
  return () => disposers.forEach(dispose => dispose())
}
