import type { ExtensionMessageChannelPlan } from '../../../../shared/extensions/extensionMessageChannels'
import type { MessageSendReceipt } from '../../../../shared/messageChannels/messageChannelApi'
import type { ChannelRequest, Delivery, MessageChannelCredential } from '../MessageChannelTransport'
import { Buffer } from 'node:buffer'
import { randomBytes, randomUUID } from 'node:crypto'
import { z } from 'zod'

const origin = 'https://ilinkai.weixin.qq.com'
const api = `${origin}/ilink/bot/`
const loginLifetime = 480_000
// iLink identifies the compatible protocol generation in the first three version fields.
const appHeaders = { 'iLink-App-Id': 'bot', 'iLink-App-ClientVersion': String(0x030001) }
const baseInfo = { channel_version: '3.0.1/lexora', bot_agent: 'Lexora' }

function postHeaders(token?: string) {
  return {
    ...appHeaders,
    'AuthorizationType': 'ilink_bot_token',
    'X-WECHAT-UIN': Buffer.from(String(randomBytes(4).readUInt32BE())).toString('base64'),
    ...(token && { Authorization: `Bearer ${token}` }),
  }
}

const opaque = z.string().regex(/^[\x21-\x7E]+$/)
const id = opaque.max(256)
const token = opaque.max(4096)
const contextToken = opaque.max(8192)
const cursor = z.string().regex(/^[\x21-\x7E]{0,16384}$/)
export const weixinCredential = z.object({
  protocol: z.literal('weixin-ilink'),
  botId: id,
  userId: id,
  token,
  contextToken,
  cursor,
}).strict()
type Credential = z.infer<typeof weixinCredential>
type Body = Extract<ExtensionMessageChannelPlan, { protocol: 'weixin-ilink' }>['body']

const codes = z.object({ ret: z.int().optional(), errcode: z.int().optional() })
function receipt(data: unknown): MessageSendReceipt {
  const result = codes.safeParse(data).data
  if (result?.ret === -14 || result?.errcode === -14)
    return { status: 'blocked', code: 'WEIXIN_SESSION_EXPIRED' }
  if (result?.ret || result?.errcode)
    return { status: 'failed', code: 'PLATFORM_REJECTED' }
  return { status: result?.ret === 0 ? 'accepted' : 'unknown' }
}

export function weixinMessage(auth: Credential, body: Body): Delivery {
  return {
    url: `${api}sendmessage`,
    headers: postHeaders(auth.token),
    body: {
      msg: {
        ...body,
        from_user_id: '',
        to_user_id: auth.userId,
        client_id: randomUUID(),
        message_type: 2,
        message_state: 2,
        context_token: auth.contextToken,
      },
      base_info: baseInfo,
    },
    receipt,
  }
}

type LoginResult
  = | { status: 'waiting' | 'scanned' | 'need_verifycode' | 'expired' | 'failed' }
    | { status: 'pairing', pairingCode: string }
    | { status: 'connected', credential: MessageChannelCredential, account?: string }

export interface LoginHandle {
  qrCode: string
  expiresAt: string
  poll: (signal: AbortSignal, verifyCode?: string) => Promise<LoginResult>
}

type Exchange = (input: ChannelRequest, signal: AbortSignal) => Promise<{ status: number, data?: unknown }>
type Pairing = Omit<Credential, 'contextToken'> & { pairingCode: string }
interface Scan { qrcode: string, status: 'waiting' | 'scanned' | 'need_verifycode' }

const success = z.object({ ret: z.literal(0).optional(), errcode: z.literal(0).optional() })
const qr = success.extend({ qrcode: opaque.max(2048), qrcode_img_content: z.string().max(4096).regex(/\S/) })
const scan = success.extend({ status: z.string(), redirect_host: z.literal('ilinkai.weixin.qq.com').optional() })
const confirmed = success.extend({
  bot_token: token,
  ilink_bot_id: id,
  ilink_user_id: id,
  baseurl: z.enum([origin, `${origin}/`]).optional(),
})
const updates = success.extend({ ret: z.literal(0), get_updates_buf: cursor.optional(), msgs: z.array(z.unknown()).optional() })
const directMessage = z.object({
  message_type: z.literal(1),
  message_state: z.literal([0, 2]).optional(),
  delete_time_ms: z.literal(0).optional(),
  from_user_id: id,
  to_user_id: id,
  group_id: z.literal('').optional(),
  context_token: contextToken,
  item_list: z.tuple([z.object({ type: z.literal(1), text_item: z.object({ text: z.string() }) })]),
})

function readUpdates(state: Pairing, data: unknown): LoginResult {
  if (receipt(data).code === 'WEIXIN_SESSION_EXPIRED')
    return { status: 'expired' }
  const result = updates.parse(data)
  if (result.get_updates_buf)
    state.cursor = result.get_updates_buf
  for (const raw of result.msgs ?? []) {
    const message = directMessage.safeParse(raw).data
    if (!message || message.from_user_id !== state.userId || message.to_user_id !== state.botId
      || message.item_list[0].text_item.text !== state.pairingCode) {
      continue
    }
    const { protocol, botId, userId, token, cursor } = state
    return { status: 'connected', credential: { protocol, botId, userId, token, cursor, contextToken: message.context_token } }
  }
  return { status: 'pairing', pairingCode: state.pairingCode }
}

function pollRequest(state: Scan | Pairing, verifyCode?: string): ChannelRequest {
  if ('pairingCode' in state) {
    return {
      url: `${api}getupdates`,
      headers: postHeaders(state.token),
      body: { get_updates_buf: state.cursor, base_info: baseInfo },
      longPoll: true,
    }
  }
  const params = new URLSearchParams({ qrcode: state.qrcode })
  if (state.status === 'need_verifycode' && verifyCode)
    params.set('verify_code', verifyCode)
  return { url: `${api}get_qrcode_status?${params}`, headers: appHeaders, longPoll: true }
}

export async function beginWeixinLogin(exchange: Exchange, signal: AbortSignal): Promise<LoginHandle> {
  const response = await exchange({ url: `${api}get_bot_qrcode?bot_type=3`, headers: postHeaders(), body: { local_token_list: [] } }, signal)
  signal.throwIfAborted()
  const { qrcode, qrcode_img_content: qrCode } = qr.parse(response.data)
  const expiry = Date.now() + loginLifetime
  // The foreground login host aborts the session on expiry, cancellation or revocation.
  let state: Scan | Pairing | undefined = { qrcode, status: 'waiting' }
  function close() {
    state = undefined
    signal.removeEventListener('abort', close)
  }
  signal.addEventListener('abort', close, { once: true })

  async function step(current: Scan | Pairing, active: AbortSignal, verifyCode?: string): Promise<LoginResult> {
    if ('qrcode' in current && current.status === 'need_verifycode' && !/^\d{1,16}$/.test(verifyCode ?? ''))
      return { status: 'need_verifycode' }
    const { status, data } = await exchange(pollRequest(current, verifyCode), active)
    active.throwIfAborted()
    if (status === 408)
      return 'pairingCode' in current ? { status: 'pairing', pairingCode: current.pairingCode } : { status: current.status }
    if (status === 401 || status === 403)
      return { status: 'expired' }
    if ('pairingCode' in current)
      return readUpdates(current, data)
    const result = scan.parse(data)
    if (result.status === 'confirmed') {
      const auth = confirmed.parse(data)
      state = {
        protocol: 'weixin-ilink',
        botId: auth.ilink_bot_id,
        userId: auth.ilink_user_id,
        token: auth.bot_token,
        cursor: '',
        pairingCode: randomBytes(6).toString('hex').toUpperCase(),
      }
      return { status: 'pairing', pairingCode: state.pairingCode }
    }
    if (result.status === 'expired' || result.status === 'verify_code_blocked')
      return { status: 'expired' }
    if (result.status.includes('need_verifycode'))
      current.status = 'need_verifycode'
    else if (result.status === 'scaned' || (result.status === 'scaned_but_redirect' && result.redirect_host))
      current.status = 'scanned'
    else if (result.status !== 'wait')
      return { status: 'failed' }
    else if (current.status === 'need_verifycode')
      current.status = 'waiting'
    return { status: current.status }
  }

  return {
    qrCode,
    expiresAt: new Date(expiry).toISOString(),
    async poll(pollSignal, verifyCode) {
      const active = signal === pollSignal ? signal : AbortSignal.any([signal, pollSignal])
      if (!state || active.aborted || Date.now() >= expiry) {
        close()
        return { status: 'expired' }
      }
      try {
        const result = await step(state, active, verifyCode)
        if (active.aborted || Date.now() >= expiry) {
          close()
          return { status: 'expired' }
        }
        if (result.status === 'connected' || result.status === 'expired' || result.status === 'failed')
          close()
        return result
      }
      catch {
        close()
        return { status: active.aborted ? 'expired' : 'failed' }
      }
    },
  }
}
