import { z } from 'zod'

export const messageChannelConcurrency = 4
export const messageChannelProtocolSchema = z.enum(['feishu-webhook', 'dingtalk-webhook', 'telegram-bot', 'weixin-ilink'])
export type MessageChannelProtocol = z.infer<typeof messageChannelProtocolSchema>

export const extensionMessageChannelSchema = z.object({
  id: z.string().max(64).regex(/^[a-z][a-z0-9.-]*$/),
  name: z.string().trim().min(1).max(80),
  protocol: messageChannelProtocolSchema,
}).strict()
export type ExtensionMessageChannel = z.infer<typeof extensionMessageChannelSchema>

export interface ExtensionMessageChannelProvider extends ExtensionMessageChannel {
  extensionId: string
  extensionName: string
  version: string
  revision: string
  /** Host-issued capability generation. Not the short-lived formatter process ID. */
  generation: string
  enabled: boolean
  available: boolean
}

// The transport budget is in UTF-16 code units, not Unicode code points.
export const messageChannelTextSchema = z.string().refine(text => text.length <= 4096 && text.trim().length > 0)
const text = messageChannelTextSchema
export const extensionMessageChannelPlanSchema = z.discriminatedUnion('protocol', [
  z.object({ protocol: z.literal('feishu-webhook'), body: z.object({ msg_type: z.literal('text'), content: z.object({ text }).strict() }).strict() }).strict(),
  z.object({ protocol: z.literal('dingtalk-webhook'), body: z.object({ msgtype: z.literal('text'), text: z.object({ content: text }).strict() }).strict() }).strict(),
  z.object({ protocol: z.literal('telegram-bot'), body: z.object({ text }).strict() }).strict(),
  z.object({ protocol: z.literal('weixin-ilink'), body: z.object({ item_list: z.tuple([z.object({ type: z.literal(1), text_item: z.object({ text }).strict() }).strict()]) }).strict() }).strict(),
])
export type ExtensionMessageChannelPlan = z.infer<typeof extensionMessageChannelPlanSchema>

export function validateMessageChannelPlan(result: unknown, protocol: MessageChannelProtocol, input: string): ExtensionMessageChannelPlan {
  const parsed = extensionMessageChannelPlanSchema.safeParse(result)
  if (!parsed.success || parsed.data.protocol !== protocol || planText(parsed.data) !== input)
    throw new Error('EXTENSION_MESSAGE_CHANNEL_INVALID_RESULT')
  return parsed.data
}

function planText(plan: ExtensionMessageChannelPlan): string {
  switch (plan.protocol) {
    case 'feishu-webhook': return plan.body.content.text
    case 'dingtalk-webhook': return plan.body.text.content
    case 'telegram-bot': return plan.body.text
    case 'weixin-ilink': return plan.body.item_list[0].text_item.text
  }
}
