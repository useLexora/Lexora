import type { DraftRecoveryApi, DraftRecoveryRecord } from '@buddy-shared/conversation/draftRecovery'
import type { ProductRecoveryItem } from '@buddy-shared/runtime/productRecovery'
import type { ChatDraftSnapshot } from './typing'
import { createBuddyUserContent } from '@buddy-shared/conversation/buddyUserContent'
import { buddyComposerDraftScopeKey } from '@buddy-shared/conversation/composerDraft'
import { draftRecoveryWorkspaceKey, sameDraftRecoveryOwner } from '@buddy-shared/conversation/draftRecovery'
import { isDraftSubmissionMethod } from '@buddy-shared/runtime/productRecovery'
import { createDraftValueFingerprint } from '../../model/drafts/draftValueFingerprint'

export function acceptedDraftSubmission(item: ProductRecoveryItem) {
  const { draftInput: input, draftReceipt: receipt, acceptedTarget: target, draftOwner: owner, content } = item
  if (item.state !== 'accepted' || !isDraftSubmissionMethod(item.method) || !input || !receipt || !target || !owner || !content
    || item.draftId !== receipt.draftId || input.expectedRevision !== String(receipt.sourceRevision)
    || receipt.committedRevision !== receipt.sourceRevision + 1) {
    return
  }
  const { scope } = input
  if (!('conversationId' in scope)) {
    if ((scope.kind === 'task' && scope.draftId !== receipt.draftId) || item.method !== 'chat.startTurn'
      || item.sourceKind !== 'draft' || item.conversationId || item.branchId) {
      return
    }
  }
  else if (item.sourceKind !== 'conversation' || scope.conversationId !== item.conversationId
    || scope.branchId !== item.branchId || scope.conversationId !== target.conversationId
    || (scope.kind === 'conversation_branch' && scope.branchId !== target.branchId)
    || (scope.kind === 'message_edit') !== (item.method === 'chat.editUserMessage')
    || (scope.kind === 'message_followup' && item.method !== 'chat.startTurn')) {
    return
  }
  return {
    id: item.id,
    commandId: item.commandId,
    method: item.method,
    owner,
    receipt,
    scope,
    target,
    sourceKey: buddyComposerDraftScopeKey(scope),
    destinationKey: buddyComposerDraftScopeKey({ kind: 'conversation_branch', ...target }),
    submitted: createDraftValueFingerprint({ ...input, content }),
    empty: createDraftValueFingerprint({ ...input, content: createBuddyUserContent() }),
  }
}

export type AcceptedDraftSubmission = NonNullable<ReturnType<typeof acceptedDraftSubmission>>
export interface StoredDraftSubmission {
  submission: AcceptedDraftSubmission
  transferred: DraftRecoveryRecord[]
}

export function matchesSubmittedDraft(submission: AcceptedDraftSubmission, draft: ChatDraftSnapshot) {
  return submission.sourceKey === draft.targetKey && draft.draftId === submission.receipt.draftId
    && draft.revision === submission.receipt.sourceRevision && draft.confirmedSnapshot === submission.submitted
}

// A closed editor can still have a local journal. Retire only the submitted value;
// carry later edits forward on the consumed revision, never send them here.
export async function settleStoredSubmission(api: DraftRecoveryApi, submission: AcceptedDraftSubmission, current: () => boolean): Promise<StoredDraftSubmission | false> {
  const { sourceKey, owner, receipt, destinationKey } = submission
  const loaded = await api.load(draftRecoveryWorkspaceKey(sourceKey))
  if (!current() || !loaded.owner || !sameDraftRecoveryOwner(loaded.owner, owner))
    return false
  const records = loaded.records.filter(record => sameDraftRecoveryOwner(record.owner, owner)
    && record.snapshot.targetKey === sourceKey && record.snapshot.draftId === receipt.draftId
    && (record.snapshot.revision === null || record.snapshot.revision < receipt.committedRevision))
  if (records.some(record => !matchesSubmittedDraft(submission, record.snapshot)))
    return false
  const transferred: DraftRecoveryRecord[] = []
  for (const { snapshot, sequence } of records) {
    if (!current())
      return false
    if (draftValue(snapshot) === submission.submitted) {
      await api.remove({ owner, editorSessionId: snapshot.editorSessionId, sequence: sequence + 1 })
      continue
    }
    const next = {
      owner,
      sequence: sequence + 1,
      snapshot: { ...snapshot, targetKey: destinationKey, revision: receipt.committedRevision, confirmedSnapshot: submission.empty },
    }
    await api.write(next)
    transferred.push(next)
  }
  return current() && { submission, transferred }
}

function draftValue(snapshot: DraftRecoveryRecord['snapshot']) {
  return createDraftValueFingerprint({
    ...snapshot,
    executionConfig: { approvalPolicy: snapshot.approvalPolicy, executionProfile: snapshot.executionProfile },
  })
}
