import { z } from 'zod'
import { buddyUserContentV1Schema } from '../conversation/buddyUserContent'
import { buddyComposerDraftExecutionConfigSchema, buddyComposerDraftModelSelectionSchema, buddyComposerDraftScopeSchema, buddyDraftParticipantsSchema } from '../conversation/composerDraft'
import { draftRecoveryOwnerSchema } from '../conversation/draftRecovery'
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
  draftOwner: draftRecoveryOwnerSchema.optional(),
  draftReceipt: z.object({
    draftId: z.string().min(1),
    sourceRevision: z.number().int().nonnegative(),
    committedRevision: z.number().int().positive(),
  }).strict().optional(),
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
interface OpenTask {
  kind: 'openTask'
  target: BranchTarget
  label: 'desktop.recovery.openTask'
}
export type ProductRecoveryAction
  = | OpenTask
    | { kind: 'restore', label: 'desktop.recovery.restore' }

export function isDraftSubmissionMethod(method: string) {
  return method === 'chat.startTurn' || method === 'chat.editUserMessage' || method === 'chat.executeCommand' || method === 'chat.queue.enqueue'
}

export function isUnsavedDraftRecovery(item: ProductRecoveryItem) {
  return item.method === 'composerDrafts.save' && (item.state === 'rejected' || item.state === 'not_accepted')
}

export function describeProductRecovery(item: ProductRecoveryItem) {
  if ((item.state !== 'rejected' && item.state !== 'not_accepted') || !item.canRestore || !item.content)
    return null
  const edit = item.method === 'chat.editUserMessage'
  const actions: ProductRecoveryAction[] = []
  let conflictAction: OpenTask | undefined
  if (!edit && item.sourceKind === 'conversation' && item.conversationId && item.branchId) {
    const target = { conversationId: item.conversationId, branchId: item.branchId }
    const action: OpenTask = { kind: 'openTask', target, label: 'desktop.recovery.openTask' }
    actions.push(action)
    if (isUnsavedDraftRecovery(item))
      conflictAction = action
  }
  actions.push({ kind: 'restore', label: 'desktop.recovery.restore' })
  return {
    heading: edit ? 'desktop.recovery.editOperation' : undefined,
    status: isUnsavedDraftRecovery(item) ? 'desktop.recovery.unsavedInput' : `desktop.recovery.${item.state}` as const,
    actions,
    conflictAction,
  } as const
}
