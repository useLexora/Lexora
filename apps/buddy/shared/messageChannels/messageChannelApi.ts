import type { RuntimeRequestContract } from '../runtime/apiContract'
import { z } from 'zod'
import { messageChannelProtocolSchema, messageChannelTextSchema } from '../extensions/extensionMessageChannels'
import { idSchema, timestampSchema, validationRequestSchemas } from '../runtime/apiValidation'

export type { MessageChannelProtocol } from '../extensions/extensionMessageChannels'
export { messageChannelProtocolSchema }

const name = z.string().trim().min(1).max(128)
const providerId = idSchema
const connectionId = idSchema
const sessionId = idSchema

export const messageChannelProviderSchema = z.object({
  providerId,
  extensionId: idSchema,
  protocol: messageChannelProtocolSchema,
  name,
}).strict()

export const messageChannelConnectionSchema = z.object({
  connectionId,
  providerId,
  protocol: messageChannelProtocolSchema,
  name,
  enabled: z.boolean(),
  status: z.enum(['ready', 'disabled', 'unavailable', 'expired', 'pairing', 'error']),
  account: name.optional(),
}).strict()

export const messageTargetRefSchema = z.object({ targetId: idSchema, bindingId: idSchema }).strict()
export const messageTargetRefsSchema = z.array(messageTargetRefSchema).min(1).max(16).refine(refs => new Set(refs.map(ref => ref.targetId)).size === refs.length)
export const messageChannelTargetSchema = messageTargetRefSchema.extend({ connectionId, name })
export const messageChannelSnapshotSchema = z.object({
  providers: z.array(messageChannelProviderSchema),
  connections: z.array(messageChannelConnectionSchema),
  targets: z.array(messageChannelTargetSchema),
}).strict()

const connectionFields = { providerId, connectionId: connectionId.optional(), name }
const webhook = z.string().trim().min(1).max(4096)
const secret = z.string().trim().min(1).max(1024).optional()
// Only the local setup command accepts credentials. Neither snapshots nor Core RPC contain them.
export const saveMessageConnectionSchema = z.discriminatedUnion('protocol', [
  z.object({ ...connectionFields, protocol: z.literal('feishu-webhook'), webhook, secret }).strict(),
  z.object({ ...connectionFields, protocol: z.literal('dingtalk-webhook'), webhook, secret }).strict(),
  z.object({ ...connectionFields, protocol: z.literal('telegram-bot'), token: z.string().trim().min(1).max(1024) }).strict(),
])
export const telegramChatIdSchema = z.string().trim().regex(/^-?[1-9]\d{0,15}$/).refine(value => Number.isSafeInteger(Number(value)))
export const saveMessageTargetSchema = z.object({
  connectionId,
  targetId: idSchema.optional(),
  name,
  chatId: telegramChatIdSchema,
}).strict()
export const beginMessageLoginSchema = z.object(connectionFields).strict()
export const messageLoginSchema = z.object({
  sessionId,
  status: z.enum(['waiting', 'scanned', 'need_verifycode', 'pairing', 'connected', 'expired', 'cancelled', 'failed']),
  expiresAt: timestampSchema,
  qrCode: z.string().min(1).max(4096).optional(),
  pairingCode: z.string().min(1).max(128).optional(),
  connectionId: connectionId.optional(),
}).strict()

export const messageSendReceiptSchema = z.object({
  status: z.enum(['accepted', 'failed', 'blocked', 'unknown']),
  code: z.string().regex(/^[A-Z][A-Z0-9_]{0,95}$/).optional(),
}).strict()
export const messageSendSchema = z.object({
  deliveryId: idSchema,
  // Original enqueue time, never refreshed on retry or after a host reconnect.
  createdAt: timestampSchema,
  attempt: z.number().int().positive(),
  target: messageTargetRefSchema,
  title: z.string().max(256),
  text: messageChannelTextSchema,
}).strict().refine(({ title, text }) => !title || messageChannelTextSchema.safeParse(`${title}\n${text}`).success)

export const messageChannelRequests = {
  list: { input: validationRequestSchemas.empty, response: messageChannelSnapshotSchema },
  saveConnection: { input: saveMessageConnectionSchema, response: messageChannelConnectionSchema },
  setEnabled: { input: z.object({ connectionId, enabled: z.boolean() }).strict(), response: messageChannelConnectionSchema },
  removeConnection: { input: z.object({ connectionId }).strict(), response: z.boolean() },
  saveTarget: { input: saveMessageTargetSchema, response: messageChannelTargetSchema },
  removeTarget: { input: messageTargetRefSchema, response: z.boolean() },
  test: { input: messageTargetRefSchema, response: messageSendReceiptSchema },
  beginLogin: { input: beginMessageLoginSchema, response: messageLoginSchema },
  pollLogin: { input: z.object({ sessionId, verifyCode: z.string().regex(/^\d{1,16}$/).optional() }).strict(), response: messageLoginSchema },
  cancelLogin: { input: z.object({ sessionId }).strict(), response: z.boolean() },
} as const

export const messageChannelHostRpc = {
  resolveTargets: { method: 'host.messageChannels.resolveTargets', input: z.object({ targets: messageTargetRefsSchema }).strict(), response: z.array(messageChannelTargetSchema).max(16) },
  send: { method: 'host.messageChannels.send', input: messageSendSchema, response: messageSendReceiptSchema },
} as const satisfies Record<string, RuntimeRequestContract>
export const messageChannelsChanged = { method: 'host.messageChannels.changed', params: validationRequestSchemas.empty } as const

export type MessageChannelProvider = z.infer<typeof messageChannelProviderSchema>
export type MessageChannelConnection = z.infer<typeof messageChannelConnectionSchema>
export type MessageTargetRef = z.infer<typeof messageTargetRefSchema>
export type MessageChannelTarget = z.infer<typeof messageChannelTargetSchema>
export type MessageChannelSnapshot = z.infer<typeof messageChannelSnapshotSchema>
export type SaveMessageConnection = z.infer<typeof saveMessageConnectionSchema>
export type SaveMessageTarget = z.infer<typeof saveMessageTargetSchema>
export type BeginMessageLogin = z.infer<typeof beginMessageLoginSchema>
export type MessageLogin = z.infer<typeof messageLoginSchema>
export type MessageSend = z.infer<typeof messageSendSchema>
export type MessageSendReceipt = z.infer<typeof messageSendReceiptSchema>

type ManagementRequests = typeof messageChannelRequests
export type MessageChannelManagement = {
  [K in keyof ManagementRequests]: (...args: K extends 'list' ? [] : [input: z.infer<ManagementRequests[K]['input']>]) => Promise<z.infer<ManagementRequests[K]['response']>>
}
export interface MessageChannelApi extends MessageChannelManagement {
  onChanged: (listener: () => void) => () => void
}

/** Core receives only this port. Resolution returns the currently authorized exact bindings. */
export interface MessageChannelPort {
  resolveTargets: (input: { targets: MessageTargetRef[] }, signal?: AbortSignal) => Promise<MessageChannelTarget[]>
  send: (input: MessageSend, signal?: AbortSignal) => Promise<MessageSendReceipt>
  subscribeChanged: (listener: () => void) => () => void
}
export interface MessageChannelHost extends MessageChannelManagement, MessageChannelPort {}
