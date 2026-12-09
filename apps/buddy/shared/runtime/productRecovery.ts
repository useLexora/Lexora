import { z } from 'zod'
import { buddyUserContentV1Schema } from '../conversation/buddyUserContent'
import { buddyComposerDraftExecutionConfigSchema, buddyComposerDraftModelSelectionSchema, buddyComposerDraftScopeSchema, buddyDraftParticipantsSchema } from '../conversation/composerDraft'
import { productRevisionSchema } from '../productProtocol/scalars'

export const recoverySourceKindSchema = z.enum(['conversation', 'draft'])

export const productRecoveryItemSchema = z.object({
  id: z.string().regex(/^[a-f0-9]{64}$/),
  commandId: z.string(),
  createdAt: z.iso.datetime(),
  method: z.string(),
  state: z.enum(['accepted', 'rejected', 'not_accepted', 'unknown', 'trust_changed']),
  conversationId: z.string().nullable(),
  branchId: z.string().nullable().optional(),
  draftId: z.string().nullable().optional(),
  editTarget: z.object({ userMessageId: z.string().min(1), revision: productRevisionSchema }).strict().optional(),
  acceptedTarget: z.object({ conversationId: z.string().min(1), branchId: z.string().min(1) }).strict().optional(),
  sourceKind: recoverySourceKindSchema.optional(),
  sourceTitle: z.string().optional(),
  draftInput: z.object({
    executionConfig: buddyComposerDraftExecutionConfigSchema,
    modelSelection: buddyComposerDraftModelSelectionSchema.nullable(),
    participants: buddyDraftParticipantsSchema.nullable().optional(),
    expectedRevision: productRevisionSchema,
    scope: buddyComposerDraftScopeSchema,
    spaceId: z.string().nullable().optional(),
  }).strict().optional(),
  content: buddyUserContentV1Schema.nullable(),
  canRestore: z.boolean(),
}).strict()
export type ProductRecoveryItem = z.infer<typeof productRecoveryItemSchema>
export const productRecoveryTargetSchema = productRecoveryItemSchema.pick({ id: true })
export const productRecoveryListSchema = z.array(productRecoveryItemSchema)

type BranchTarget = NonNullable<ProductRecoveryItem['acceptedTarget']>
export type ProductRecoveryEditTarget = BranchTarget & NonNullable<ProductRecoveryItem['editTarget']> & { draftId: string }
interface OpenTask {
  kind: 'openTask'
  target: BranchTarget
  label: 'desktop.recovery.openTask' | 'desktop.recovery.openAcceptedBranch'
}
export type ProductRecoveryAction
  = | OpenTask
    | { kind: 'openEdit', target: ProductRecoveryEditTarget, label: 'desktop.recovery.openEdit' }
    | { kind: 'restore', label: 'desktop.recovery.restore' | 'desktop.recovery.restoreEditCopy' | 'desktop.recovery.openRecoveredDraft' }
    | { kind: 'acknowledge', label: 'desktop.recovery.acknowledge' }

export function isDraftSubmissionMethod(method: string) {
  return method === 'chat.startTurn' || method === 'chat.editUserMessage' || method === 'chat.executeCommand' || method === 'chat.queue.enqueue'
}

export function isUnsavedDraftRecovery(item: ProductRecoveryItem) {
  return item.method === 'composerDrafts.save' && (item.state === 'rejected' || item.state === 'not_accepted')
}

export function describeProductRecovery(item: ProductRecoveryItem) {
  const failed = item.state === 'rejected' || item.state === 'not_accepted'
  const edit = item.method === 'chat.editUserMessage'
  const unsaved = isUnsavedDraftRecovery(item) && item.canRestore
  const actions: ProductRecoveryAction[] = []
  let conflictAction: OpenTask | undefined
  const branch = item.conversationId && item.branchId ? { conversationId: item.conversationId, branchId: item.branchId } : null
  const editTarget = edit && failed && item.editTarget && branch && item.draftId ? { ...item.editTarget, ...branch, draftId: item.draftId } : null
  if (editTarget)
    actions.push({ kind: 'openEdit', target: editTarget, label: 'desktop.recovery.openEdit' })
  if (item.state === 'accepted' && isDraftSubmissionMethod(item.method)) {
    if (item.acceptedTarget)
      actions.push({ kind: 'openTask', target: item.acceptedTarget, label: edit ? 'desktop.recovery.openAcceptedBranch' : 'desktop.recovery.openTask' })
  }
  else if (!edit && item.state !== 'trust_changed' && item.sourceKind === 'conversation' && branch) {
    const action: OpenTask = { kind: 'openTask', target: branch, label: 'desktop.recovery.openTask' }
    actions.push(action)
    if (unsaved)
      conflictAction = action
  }
  if (failed && item.canRestore)
    actions.push({ kind: 'restore', label: editTarget ? 'desktop.recovery.restoreEditCopy' : edit ? 'desktop.recovery.openRecoveredDraft' : 'desktop.recovery.restore' })
  if (failed || item.state === 'accepted')
    actions.push({ kind: 'acknowledge', label: 'desktop.recovery.acknowledge' })
  return {
    heading: edit ? 'desktop.recovery.editOperation' : undefined,
    status: unsaved ? 'desktop.recovery.unsavedInput' : edit && item.state === 'unknown' ? 'desktop.recovery.editChecking' : `desktop.recovery.${item.state}` as const,
    actions,
    conflictAction,
    keepOpenAfterNavigation: !edit && failed && item.canRestore,
  } as const
}
