import type { DesktopNetwork } from '../../network/DesktopNetwork'
import type { MessageChannelTransport } from '../MessageChannelTransport'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMessageChannelTransport, messageChannelCredentialSchema } from '../MessageChannelTransport'

type Send = Parameters<MessageChannelTransport['send']>[0]
const signal = new AbortController().signal
const feishu = {
  credential: { protocol: 'feishu-webhook', webhook: 'https://open.feishu.cn/open-apis/bot/v2/hook/test-key', secret: 'demo' },
  plan: { protocol: 'feishu-webhook', body: { msg_type: 'text', content: { text: '提醒' } } },
} satisfies Send
const ding = {
  credential: { protocol: 'dingtalk-webhook', webhook: 'https://oapi.dingtalk.com/robot/send?access_token=test-key', secret: 'SECdemo' },
  plan: { protocol: 'dingtalk-webhook', body: { msgtype: 'text', text: { content: '提醒' } } },
} satisfies Send
const telegram = {
  credential: { protocol: 'telegram-bot', token: '123456:fake_test-token' },
  plan: { protocol: 'telegram-bot', body: { text: '提醒' } },
  chatId: '-100002',
} satisfies Send

function setup() {
  const request = vi.fn<DesktopNetwork['request']>()
  return { request, ...createMessageChannelTransport({ request }) }
}

afterEach(() => vi.restoreAllMocks())

describe('host-owned bot credentials and destinations', () => {
  it('signs the empty string with the Feishu timestamp + newline + secret as key', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1599360473123)
    const { send, request } = setup()
    request.mockResolvedValueOnce(Response.json({ code: 0, StatusCode: 0 }))
    expect(await send(feishu, signal)).toEqual({ status: 'accepted' })
    const [url, init] = request.mock.calls[0]
    expect(url).toBe(feishu.credential.webhook)
    expect(init.method).toBe('POST')
    expect(init.headers['Content-Type']).toBe('application/json')
    expect(JSON.parse(new TextDecoder().decode(init.body))).toEqual({
      ...feishu.plan.body,
      timestamp: '1599360473',
      sign: 'l1N0gAcBjdwBvGm1xMjOF0XSyaLRpR7tuO5dHfhAYc8=',
    })
  })

  it('signs DingTalk milliseconds with the secret as key and encodes the signature once in the URL', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1599360473123)
    const { send, request } = setup()
    request.mockResolvedValueOnce(Response.json({ errcode: 0 }))
    expect(await send(ding, signal)).toEqual({ status: 'accepted' })
    const [url, init] = request.mock.calls[0]
    expect(url).toBe(`${ding.credential.webhook}&timestamp=1599360473123&sign=1HQs9f3cSAHzovKqY78he1KVa4lpHx38oe3kOWE08vc%3D`)
    expect(JSON.parse(new TextDecoder().decode(init.body))).toEqual(ding.plan.body)
  })

  it('does not invent signature fields when the webhook uses other security settings', async () => {
    const { send, request } = setup()
    for (const channel of [ding, feishu]) {
      request.mockResolvedValueOnce(Response.json({ code: 0, errcode: 0 }))
      expect(await send({ ...channel, credential: { ...channel.credential, secret: undefined } }, signal)).toEqual({ status: 'accepted' })
      const [url, init] = request.mock.calls.at(-1)!
      expect(url).toBe(channel.credential.webhook)
      expect(JSON.parse(new TextDecoder().decode(init.body))).toEqual(channel.plan.body)
    }
  })

  it('sends only to the stored Telegram chat, and verifies the resulting message belongs to that chat', async () => {
    const { send, request, validateChatId } = setup()
    expect(validateChatId(' 123 ')).toBe('123')
    request.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 3, chat: { id: -100002 } } }))
    expect(await send(telegram, signal)).toEqual({ status: 'accepted' })
    const [url, init] = request.mock.calls[0]
    expect(url).toBe('https://api.telegram.org/bot123456:fake_test-token/sendMessage')
    expect(JSON.parse(new TextDecoder().decode(init.body))).toEqual({ text: '提醒', chat_id: telegram.chatId })
    request.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 3, chat: { id: -100003 } } }))
    expect(await send(telegram, signal)).toEqual({ status: 'unknown' })
  })

  it('rejects alternate origins, normalized paths, credentials, extra parameters and token injection before dispatch', async () => {
    const { send, request } = setup()
    const invalid = [
      ...[
        'http://open.feishu.cn/open-apis/bot/v2/hook/test',
        'https://open.feishu.cn.example.com/open-apis/bot/v2/hook/test',
        'https://user@open.feishu.cn/open-apis/bot/v2/hook/test',
        'https://open.feishu.cn:443/open-apis/bot/v2/hook/test',
        'https://open.feishu.cn/path/../open-apis/bot/v2/hook/test',
        `${feishu.credential.webhook}/more`,
        `${feishu.credential.webhook}%2Fmore`,
        `${feishu.credential.webhook}?extra=true`,
        `${feishu.credential.webhook}#fragment`,
      ].map(webhook => ({ ...feishu, credential: { ...feishu.credential, webhook } })),
      ...['&access_token=other', '&timestamp=1&sign=extra', '%26other=1', '\n'].map(extra => ({ ...ding, credential: { ...ding.credential, webhook: ding.credential.webhook + extra } })),
      { ...telegram, credential: { ...telegram.credential, token: '1234:token/other?x' } },
      { ...feishu, credential: { ...feishu.credential, secret: 'a\r\nb' } },
    ]
    for (const input of invalid) {
      expect(messageChannelCredentialSchema.safeParse(input.credential).success).toBe(false)
      expect((await send(input, signal)).status).toBe('blocked')
    }
    expect(request).not.toHaveBeenCalled()
  })

  it('rejects swapped protocols, injected targets, bad chat IDs and oversize text or serialized bytes locally', async () => {
    const { send, request } = setup()
    const invalid = [
      { ...feishu, plan: ding.plan },
      { ...feishu, chatId: '-1' },
      { ...telegram, plan: { ...telegram.plan, body: { ...telegram.plan.body, chat_id: 'other' } } },
      { ...feishu, plan: { ...feishu.plan, body: { ...feishu.plan.body, sign: 'injected' } } },
      ...[undefined, '0', '01', '@renamable', '1e3', '9007199254740992'].map(chatId => ({ ...telegram, chatId })),
      ...['x'.repeat(4097), `x${'\0'.repeat(4095)}`].map(text => ({ ...feishu, plan: { ...feishu.plan, body: { ...feishu.plan.body, content: { text } } } })),
    ]
    for (const input of invalid)
      expect((await send(input, signal)).status).toBe('blocked')
    expect(request).not.toHaveBeenCalled()
  })
})

describe('single-attempt receipts', () => {
  it.each([
    [feishu, { code: 19021, StatusCode: 0, msg: 'credential material' }, 'failed'],
    [feishu, { code: '0' }, 'unknown'],
    [feishu, { StatusCode: 0 }, 'unknown'],
    [ding, { errcode: 310000, errmsg: 'credential material' }, 'failed'],
    [ding, { code: 0 }, 'unknown'],
    [telegram, { ok: false, description: 'credential material' }, 'failed'],
    [telegram, { ok: true }, 'unknown'],
  ] as const)('validates the platform receipt %# without exposing remote messages', async (input, data, status) => {
    const { send, request } = setup()
    request.mockResolvedValueOnce(Response.json(data))
    const result = await send(input, signal)
    expect(result.status).toBe(status)
    expect(JSON.stringify(result)).not.toContain('credential material')
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('never follows redirects or retries ambiguous replies, disconnects or HTTP errors', async () => {
    const { send, request } = setup()
    request.mockResolvedValueOnce(Response.redirect('https://untrusted.example/', 307))
      .mockResolvedValueOnce(Response.json({ code: 0 }, { status: 429 }))
      .mockResolvedValueOnce(Response.json({ code: 0 }, { status: 503 }))
      .mockResolvedValueOnce(new Response('not JSON'))
      .mockRejectedValueOnce(new Error(`${feishu.credential.webhook} ${feishu.credential.secret}`))
    for (const status of ['blocked', 'failed', 'unknown', 'unknown', 'unknown']) {
      const result = await send(feishu, signal)
      expect(result.status).toBe(status)
      expect(JSON.stringify(result)).not.toMatch(/https|test-key|demo/)
    }
    expect(request.mock.calls.map(([url]) => url)).toEqual(Array.from({ length: 5 }).fill(feishu.credential.webhook))
  })

  it('stops streaming after the byte cap even when content-length lies', async () => {
    const { send, request } = setup()
    const cancel = vi.fn()
    const body = new ReadableStream({
      start(c) { c.enqueue(new Uint8Array(65537)) },
      cancel,
    })
    request.mockResolvedValueOnce(new Response(body, { headers: { 'content-length': '1' } }))
    expect(await send(feishu, signal)).toEqual({ status: 'unknown' })
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('distinguishes cancellation before dispatch from loss of a pending response', async () => {
    const { send, request } = setup()
    expect((await send(feishu, AbortSignal.abort())).status).toBe('blocked')
    expect(request).not.toHaveBeenCalled()
    const caller = new AbortController()
    const deadline = new AbortController()
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal)
    for (const controller of [caller, deadline]) {
      const cancel = vi.fn()
      request.mockResolvedValueOnce(new Response(new ReadableStream({ cancel })))
      const result = send(feishu, controller === caller ? caller.signal : signal)
      await Promise.resolve()
      controller.abort(new Error(feishu.credential.webhook))
      expect(await result).toEqual({ status: 'unknown' })
      expect(cancel).toHaveBeenCalledOnce()
      expect(request.mock.calls.at(-1)![1].signal.aborted).toBe(true)
    }
    expect(timeout).toHaveBeenCalledWith(15_000)
    expect(request).toHaveBeenCalledTimes(2)
  })
})
