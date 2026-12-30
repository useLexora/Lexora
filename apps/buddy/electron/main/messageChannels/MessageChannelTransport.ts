import type { ExtensionMessageChannelPlan } from '../../../shared/extensions/extensionMessageChannels'
import type { MessageSendReceipt } from '../../../shared/messageChannels/messageChannelApi'
import type { DesktopNetwork } from '../network/DesktopNetwork'
import type { LoginHandle } from './protocols/weixin'
import { Buffer } from 'node:buffer'
import { z } from 'zod'
import { readResponseBytes } from '../../../platform/network/publicWebTransport'
import { extensionMessageChannelPlanSchema } from '../../../shared/extensions/extensionMessageChannels'
import { dingtalkCredential, dingtalkMessage, feishuCredential, feishuMessage, telegramCredential, telegramMessage, validateChatId } from './protocols/bots'
import { beginWeixinLogin, weixinCredential, weixinMessage } from './protocols/weixin'

export type { LoginHandle }

export const messageChannelCredentialSchema = z.discriminatedUnion('protocol', [
  feishuCredential,
  weixinCredential,
  dingtalkCredential,
  telegramCredential,
])
export type MessageChannelCredential = z.infer<typeof messageChannelCredentialSchema>

interface SendInput {
  credential: MessageChannelCredential
  plan: ExtensionMessageChannelPlan
  chatId?: string
}

export interface MessageChannelTransport {
  validateChatId: (chatId: string) => string
  send: (input: SendInput, signal: AbortSignal) => Promise<MessageSendReceipt>
  beginLogin: (signal: AbortSignal) => Promise<LoginHandle>
}

// Only trusted protocol builders create wire requests. No URL, header or target comes from a formatter.
export interface ChannelRequest {
  url: string
  headers?: Record<string, string>
  body?: object
  longPoll?: boolean
}
export interface Delivery extends ChannelRequest {
  body: object
  receipt: (data: unknown) => MessageSendReceipt
}

function prepare({ credential, plan, chatId }: SendInput): Delivery | undefined {
  const auth = messageChannelCredentialSchema.safeParse(credential).data
  const message = extensionMessageChannelPlanSchema.safeParse(plan).data
  if (!auth || !message || (auth.protocol !== 'telegram-bot' && chatId !== undefined))
    return
  if (auth.protocol === 'feishu-webhook' && message.protocol === auth.protocol)
    return feishuMessage(auth, message.body)
  if (auth.protocol === 'weixin-ilink' && message.protocol === auth.protocol)
    return weixinMessage(auth, message.body)
  if (auth.protocol === 'dingtalk-webhook' && message.protocol === auth.protocol)
    return dingtalkMessage(auth, message.body)
  if (auth.protocol === 'telegram-bot' && message.protocol === auth.protocol && chatId)
    return telegramMessage(auth, message.body, validateChatId(chatId))
}

export function createMessageChannelTransport(network: Pick<DesktopNetwork, 'request'>): MessageChannelTransport {
  // DesktopNetwork.request uses requestThroughHost with manual redirects and no cookies.
  async function exchange(input: ChannelRequest, signal: AbortSignal) {
    const body = input.body && Buffer.from(JSON.stringify(input.body))
    const limit = input.url.startsWith('https://open.feishu.cn/') ? 20_000 : 32 * 1024
    if (signal.aborted || input.url.length > 8192 || (body && body.length > limit))
      return { status: 0 }
    const deadline = AbortSignal.timeout(input.longPoll ? 35_000 : 15_000)
    const active = AbortSignal.any([signal, deadline])
    try {
      const response = await network.request(input.url, {
        method: body ? 'POST' : 'GET',
        headers: { 'Accept': 'application/json', 'Cache-Control': 'no-store', ...(body && { 'Content-Type': 'application/json' }), ...input.headers },
        body,
        signal: active,
      })
      if (active.aborted || response.redirected || !response.ok) {
        await response.body?.cancel().catch(() => {})
        active.throwIfAborted()
        return { status: response.redirected ? 302 : response.status }
      }
      const bytes = await readResponseBytes(response, input.longPoll ? 512 * 1024 : 64 * 1024, active)
      const data: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
      return { status: response.status, data }
    }
    catch {
      if (input.longPoll && deadline.aborted && !signal.aborted)
        return { status: 408 }
      throw new Error('MESSAGE_CHANNEL_REQUEST_FAILED')
    }
  }

  return {
    validateChatId,
    async beginLogin(signal) {
      try {
        return await beginWeixinLogin(exchange, signal)
      }
      catch {
        throw new Error('MESSAGE_CHANNEL_LOGIN_FAILED')
      }
    },
    async send(input, signal) {
      let delivery: Delivery | undefined
      try {
        if (!signal.aborted)
          delivery = prepare(input)
      }
      catch {
        return { status: 'blocked', code: 'INVALID_BINDING' }
      }
      if (!delivery)
        return { status: 'blocked', code: signal.aborted ? 'CANCELLED' : 'INVALID_BINDING' }
      try {
        const { status, data } = await exchange(delivery, signal)
        if (!status || (status >= 300 && status < 400))
          return { status: 'blocked', code: status ? 'REDIRECT_DENIED' : 'REQUEST_LIMIT' }
        if (status >= 500 || status === 408 || signal.aborted)
          return { status: 'unknown' }
        if (status >= 400) {
          if (input.credential.protocol === 'weixin-ilink' && (status === 401 || status === 403))
            return { status: 'blocked', code: 'WEIXIN_SESSION_EXPIRED' }
          return { status: 'failed', code: 'HTTP_REJECTED' }
        }
        return delivery.receipt(data)
      }
      catch {
        // Once dispatched a timeout, disconnect or malformed reply cannot prove non-delivery.
        return { status: 'unknown' }
      }
    },
  }
}
