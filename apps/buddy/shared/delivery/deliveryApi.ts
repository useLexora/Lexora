import type { RuntimeRequestContract } from '../runtime/apiContract'
import { z } from 'zod'
import { messageSendReceiptSchema, messageTargetRefSchema, messageTargetRefsSchema } from '../messageChannels/messageChannelApi'
import { idSchema, optionalCursorSchema, optionalLimitSchema, timestampSchema } from '../runtime/apiValidation'

export const deliveryScopeSchema = z.enum(['run', 'automation', 'global'])
export const deliveryTriggerSchema = z.enum(['completed', 'failed', 'approval'])
export const deliveryContentSchema = z.enum(['status', 'preview', 'result'])
export const deliveryStatusSchema = z.enum(['queued', 'sending', ...messageSendReceiptSchema.shape.status.options, 'cancelled'])
const revision = z.number().int().positive()
const ruleFields = { targets: messageTargetRefsSchema, enabled: z.boolean() }
const terminal = deliveryTriggerSchema.exclude(['approval'])
const runRule = z.object({
  ...ruleFields,
  scope: z.literal('run'),
  runId: idSchema,
  trigger: terminal,
  content: deliveryContentSchema,
}).strict()
const automationRule = z.object({
  ...ruleFields,
  scope: z.literal('automation'),
  automationId: idSchema,
  automationRevision: revision,
  /** Omission never authorizes manual occurrences. */
  includeManual: z.boolean().optional(),
  trigger: terminal,
  content: deliveryContentSchema,
}).strict()
const globalRule = z.object({
  ...ruleFields,
  scope: z.literal('global'),
  trigger: deliveryTriggerSchema,
  content: z.literal('status'),
}).strict()
const saved = { ruleId: idSchema, revision }
export const deliveryRuleSchema = z.discriminatedUnion('scope', [
  runRule.extend(saved),
  automationRule.extend(saved),
  globalRule.extend(saved),
])
const mutation = { ruleId: idSchema.optional(), expectedRevision: revision.nullable() }
export const saveDeliveryRuleSchema = z.discriminatedUnion('scope', [
  runRule.extend(mutation),
  automationRule.extend(mutation),
  globalRule.extend(mutation),
]).refine(input => (input.ruleId === undefined) === (input.expectedRevision === null))
export const removeDeliveryRuleSchema = z.object({ ruleId: idSchema, expectedRevision: revision }).strict()
export const listDeliveryRulesSchema = z.object({
  scope: deliveryScopeSchema.optional(),
  runId: idSchema.optional(),
  automationId: idSchema.optional(),
}).strict()

export const deliveryRecordSchema = z.object({
  deliveryId: idSchema,
  ruleId: idSchema,
  scope: deliveryScopeSchema,
  trigger: deliveryTriggerSchema,
  content: deliveryContentSchema,
  target: messageTargetRefSchema,
  conversationId: idSchema.optional(),
  runId: idSchema.optional(),
  automationId: idSchema.optional(),
  occurrenceId: idSchema.optional(),
  status: deliveryStatusSchema,
  /** Core eligibility only; the host must still authorize the exact target at send time. */
  retryable: z.boolean(),
  attempt: z.number().int().nonnegative(),
  code: messageSendReceiptSchema.shape.code,
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
}).strict().refine(record => (record.scope === 'global' ? record.content === 'status' : record.trigger !== 'approval')
  && (!record.retryable || record.status === 'failed' || record.status === 'unknown'))
export const listDeliveriesSchema = z.object({
  runId: idSchema.optional(),
  automationId: idSchema.optional(),
  occurrenceId: idSchema.optional(),
  limit: optionalLimitSchema,
  cursor: optionalCursorSchema,
}).strict()
export const deliveryPageSchema = z.object({
  items: z.array(deliveryRecordSchema),
  nextCursor: optionalCursorSchema.unwrap().nullable(),
}).strict()
export const retryDeliverySchema = z.object({
  deliveryId: idSchema,
  expectedAttempt: z.number().int().nonnegative(),
  confirmDuplicateRisk: z.boolean().optional(),
}).strict()

export const deliveryRpc = {
  listRules: { method: 'delivery.listRules', input: listDeliveryRulesSchema, response: z.array(deliveryRuleSchema) },
  saveRule: { method: 'delivery.saveRule', input: saveDeliveryRuleSchema, response: deliveryRuleSchema },
  removeRule: { method: 'delivery.removeRule', input: removeDeliveryRuleSchema, response: z.boolean() },
  listDeliveries: { method: 'delivery.listDeliveries', input: listDeliveriesSchema, response: deliveryPageSchema },
  retry: { method: 'delivery.retry', input: retryDeliverySchema, response: deliveryRecordSchema },
} as const satisfies Record<string, RuntimeRequestContract>
export const deliveryChanged = {
  method: 'delivery.changed',
  params: z.object({ kind: z.enum(['rules', 'records']) }).strict(),
} as const
export type DeliveryChangeKind = z.infer<typeof deliveryChanged.params>['kind']

export type DeliveryScope = z.infer<typeof deliveryScopeSchema>
export type DeliveryTrigger = z.infer<typeof deliveryTriggerSchema>
export type DeliveryContent = z.infer<typeof deliveryContentSchema>
export type DeliveryStatus = z.infer<typeof deliveryStatusSchema>
export type DeliveryRule = z.infer<typeof deliveryRuleSchema>
export type SaveDeliveryRule = z.infer<typeof saveDeliveryRuleSchema>
export type RemoveDeliveryRule = z.infer<typeof removeDeliveryRuleSchema>
export type ListDeliveryRules = z.infer<typeof listDeliveryRulesSchema>
export type DeliveryRecord = z.infer<typeof deliveryRecordSchema>
export type ListDeliveries = z.infer<typeof listDeliveriesSchema>
export type DeliveryPage = z.infer<typeof deliveryPageSchema>
export type RetryDelivery = z.infer<typeof retryDeliverySchema>

export interface DeliveryApi {
  listRules: (input?: ListDeliveryRules) => Promise<DeliveryRule[]>
  saveRule: (input: SaveDeliveryRule) => Promise<DeliveryRule>
  removeRule: (input: RemoveDeliveryRule) => Promise<boolean>
  listDeliveries: (input?: ListDeliveries) => Promise<DeliveryPage>
  retry: (input: RetryDelivery) => Promise<DeliveryRecord>
  onChanged: (listener: (kind: DeliveryChangeKind) => void) => () => void
}

type DeliveryRequests = typeof deliveryRpc
type DeliveryResult<K extends keyof DeliveryRequests> = z.infer<DeliveryRequests[K]['response']>
export type DeliveryService = {
  [K in keyof DeliveryRequests]: (input: z.infer<DeliveryRequests[K]['input']>, signal?: AbortSignal) => DeliveryResult<K> | Promise<DeliveryResult<K>>
}
