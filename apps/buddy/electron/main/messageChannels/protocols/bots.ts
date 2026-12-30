import type { ExtensionMessageChannelPlan } from '../../../../shared/extensions/extensionMessageChannels'
import type { MessageSendReceipt } from '../../../../shared/messageChannels/messageChannelApi'
import type { Delivery } from '../MessageChannelTransport'
import { createHmac } from 'node:crypto'
import { z } from 'zod'
import { telegramChatIdSchema } from '../../../../shared/messageChannels/messageChannelApi'

type Body<P extends ExtensionMessageChannelPlan['protocol']> = Extract<ExtensionMessageChannelPlan, { protocol: P }>['body']

// Match the raw webhook, before URL parsing can normalize away e.g. dot segments or userinfo.
const secret = z.string().regex(/^[\x21-\x7E]{1,1024}$/).optional()
export const feishuCredential = z.object({
  protocol: z.literal('feishu-webhook'),
  webhook: z.string().regex(/^https:\/\/open\.feishu\.cn\/open-apis\/bot\/v2\/hook\/[\w-]{1,256}$/),
  secret,
}).strict()

const feishuResult = z.object({ code: z.int() })
const dingtalkResult = z.object({ errcode: z.int() })

function codeReceipt(code: number | undefined): MessageSendReceipt {
  if (code === undefined)
    return { status: 'unknown' }
  return code === 0 ? { status: 'accepted' } : { status: 'failed', code: 'PLATFORM_REJECTED' }
}

export function feishuMessage(auth: z.infer<typeof feishuCredential>, body: Body<'feishu-webhook'>): Delivery {
  const timestamp = String(Math.floor(Date.now() / 1000))
  const sign = auth.secret && createHmac('sha256', `${timestamp}\n${auth.secret}`).digest('base64')
  return {
    url: auth.webhook,
    body: sign ? { ...body, timestamp, sign } : body,
    receipt: data => codeReceipt(feishuResult.safeParse(data).data?.code),
  }
}

export const dingtalkCredential = z.object({
  protocol: z.literal('dingtalk-webhook'),
  webhook: z.string().regex(/^https:\/\/oapi\.dingtalk\.com\/robot\/send\?access_token=[\w-]{1,512}$/),
  secret,
}).strict()

export function dingtalkMessage(auth: z.infer<typeof dingtalkCredential>, body: Body<'dingtalk-webhook'>): Delivery {
  const url = new URL(auth.webhook)
  if (auth.secret) {
    const timestamp = String(Date.now())
    const sign = createHmac('sha256', auth.secret).update(`${timestamp}\n${auth.secret}`).digest('base64')
    url.searchParams.set('timestamp', timestamp)
    url.searchParams.set('sign', sign)
  }
  return {
    url: url.href,
    body,
    receipt: data => codeReceipt(dingtalkResult.safeParse(data).data?.errcode),
  }
}

export const telegramCredential = z.object({
  protocol: z.literal('telegram-bot'),
  token: z.string().regex(/^[1-9]\d{0,19}:[\w-]{1,256}$/),
}).strict()

// Restrict targets to immutable numeric identities, not transferable @usernames.
export function validateChatId(chatId: string): string {
  const target = telegramChatIdSchema.safeParse(chatId)
  if (!target.success)
    throw new Error('INVALID_CHAT_ID')
  return target.data
}

const telegramResult = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(false) }),
  z.object({ ok: z.literal(true), result: z.object({ message_id: z.int().nonnegative(), chat: z.object({ id: z.int() }) }) }),
])

export function telegramMessage(auth: z.infer<typeof telegramCredential>, body: Body<'telegram-bot'>, chatId: string): Delivery {
  return {
    url: `https://api.telegram.org/bot${auth.token}/sendMessage`,
    body: { ...body, chat_id: chatId },
    receipt(data) {
      const response = telegramResult.safeParse(data).data
      if (response?.ok === false)
        return { status: 'failed', code: 'PLATFORM_REJECTED' }
      return { status: response && String(response.result.chat.id) === chatId ? 'accepted' : 'unknown' }
    },
  }
}
