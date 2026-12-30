import type { ExtensionMessageChannelPlan } from '../../../../shared/extensions/extensionMessageChannels'
import type { DesktopNetwork } from '../../network/DesktopNetwork'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMessageChannelTransport } from '../MessageChannelTransport'

const origin = 'https://ilinkai.weixin.qq.com'
const api = `${origin}/ilink/bot/`
const qr = { qrcode: 'opaque&verify_code=fake+', qrcode_img_content: 'weixin://display-only' }
const confirmed = { status: 'confirmed', baseurl: `${origin}/`, ilink_bot_id: 'bot-a', ilink_user_id: 'owner-a', bot_token: 'private-token' }
const plan = { protocol: 'weixin-ilink', body: { item_list: [{ type: 1, text_item: { text: '提醒' } }] } } satisfies ExtensionMessageChannelPlan
const credential = { protocol: 'weixin-ilink', botId: 'bot-a', userId: 'owner-a', token: 'private-token', contextToken: 'private-context', cursor: 'cursor-2' } as const

function setup() {
  const request = vi.fn<DesktopNetwork['request']>()
  const { signal } = new AbortController()
  function reply(...values: unknown[]) {
    for (const value of values)
      request.mockResolvedValueOnce(Response.json(value))
  }
  function last() {
    const [url, { body, method, headers }] = request.mock.calls.at(-1)!
    return { url, method, headers, body: body && JSON.parse(new TextDecoder().decode(body)) as unknown }
  }
  return { request, reply, last, signal, ...createMessageChannelTransport({ request }) }
}

function direct(pairingCode: string) {
  return {
    message_type: 1,
    message_state: 2,
    from_user_id: 'owner-a',
    to_user_id: 'bot-a',
    context_token: 'private-context',
    item_list: [{ type: 1, text_item: { text: pairingCode } }],
  }
}

afterEach(() => vi.restoreAllMocks())

describe('iLink self binding', () => {
  it('separates display QR, poll key and one-time PIN, then binds only a matching private message and replies using its context', async () => {
    const { beginLogin, send, reply, last, signal, request } = setup()
    reply(qr, { status: 'wait' }, { status: 'confirmed_but_need_verifycode' }, { status: 'scaned' }, confirmed)
    const handle = await beginLogin(signal)
    expect(handle.qrCode).toBe(qr.qrcode_img_content)
    expect(last()).toMatchObject({ url: `${api}get_bot_qrcode?bot_type=3`, method: 'POST', body: { local_token_list: [] } })
    expect(last().body).toEqual({ local_token_list: [] })
    expect(last().headers).toMatchObject({ 'iLink-App-Id': 'bot', 'iLink-App-ClientVersion': '196609', 'AuthorizationType': 'ilink_bot_token' })
    expect(last().headers).not.toHaveProperty('Authorization')
    expect(last().headers['X-WECHAT-UIN']).toBeTruthy()
    expect(await handle.poll(signal, '999999')).toEqual({ status: 'waiting' })
    const statusUrl = `${api}get_qrcode_status?qrcode=opaque%26verify_code%3Dfake%2B`
    expect(last()).toMatchObject({ url: statusUrl, method: 'GET', body: undefined })
    expect(last().headers).not.toHaveProperty('AuthorizationType')
    expect(last().headers).not.toHaveProperty('X-WECHAT-UIN')
    expect(await handle.poll(signal)).toEqual({ status: 'need_verifycode' })
    expect(await handle.poll(signal, '123&evil')).toEqual({ status: 'need_verifycode' })
    expect(request).toHaveBeenCalledTimes(3)
    expect(await handle.poll(signal, '001234')).toEqual({ status: 'scanned' })
    expect(last().url).toBe(`${statusUrl}&verify_code=001234`)
    const pairing = await handle.poll(signal)
    expect(last().url).toBe(statusUrl)
    if (pairing.status !== 'pairing')
      throw new Error('pairing expected')
    expect(pairing).toEqual({ status: 'pairing', pairingCode: expect.stringMatching(/^[A-F0-9]{12}$/) })
    const matched = direct(pairing.pairingCode)
    reply({
      ret: 0,
      get_updates_buf: 'cursor-1',
      msgs: [
        { ...matched, from_user_id: 'other-owner' },
        { ...matched, to_user_id: 'other-bot' },
        { ...matched, group_id: 'some-group' },
        { ...matched, message_type: 2 },
        { ...matched, delete_time_ms: 1 },
        { ...matched, context_token: '' },
        { ...matched, context_token: undefined },
        direct(`${pairing.pairingCode}x`),
      ],
    }, { ret: 0, get_updates_buf: '', msgs: [] }, { ret: 0, get_updates_buf: 'cursor-2', msgs: [matched] })
    expect(await handle.poll(signal)).toEqual(pairing)
    expect(last()).toMatchObject({
      url: `${api}getupdates`,
      method: 'POST',
      headers: { Authorization: 'Bearer private-token', AuthorizationType: 'ilink_bot_token' },
      body: { get_updates_buf: '', base_info: { channel_version: '3.0.1/lexora' } },
    })
    expect(await handle.poll(signal)).toEqual(pairing)
    expect(last().body).toMatchObject({ get_updates_buf: 'cursor-1' })
    const connected = await handle.poll(signal)
    expect(last().body).toMatchObject({ get_updates_buf: 'cursor-1' })
    expect(connected).toEqual({ status: 'connected', credential })
    expect(await handle.poll(signal)).toEqual({ status: 'expired' })
    if (connected.status !== 'connected')
      throw new Error('connection expected')
    reply({ ret: 0, errmsg: '' })
    expect(await send({ credential: connected.credential, plan }, signal)).toEqual({ status: 'accepted' })
    expect(last()).toMatchObject({ url: `${api}sendmessage`, method: 'POST', headers: { Authorization: 'Bearer private-token' } })
    expect(last().body).toEqual({
      msg: { ...plan.body, from_user_id: '', to_user_id: 'owner-a', client_id: expect.any(String), message_type: 2, message_state: 2, context_token: 'private-context' },
      base_info: { channel_version: '3.0.1/lexora', bot_agent: 'Lexora' },
    })
    expect(request).toHaveBeenCalledTimes(9)
  })

  it.each([
    { ...confirmed, baseurl: 'http://ilinkai.weixin.qq.com' },
    { ...confirmed, baseurl: `${origin}.example.org` },
    { ...confirmed, baseurl: `${origin}/different` },
    { ...confirmed, baseurl: `${origin}@example.org` },
    { ...confirmed, bot_token: 'invalid\r\nheader' },
    { ...confirmed, ilink_user_id: '' },
    { ...confirmed, ilink_bot_id: undefined },
    { ...confirmed, errcode: 1 },
    { status: 'scaned_but_redirect', redirect_host: 'untrusted.example.org' },
    { status: 'binded_redirect' },
  ])('never sends credentials or follows an untrusted/incomplete confirmation %#', async (data) => {
    const { beginLogin, signal, reply, request } = setup()
    reply(qr, data)
    const login = await beginLogin(signal)
    expect(await login.poll(signal)).toEqual({ status: 'failed' })
    expect(await login.poll(signal)).toEqual({ status: 'expired' })
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('clears expired login state and never reuses an old account cursor or code', async () => {
    const { beginLogin, signal, last, reply } = setup()
    reply(qr, confirmed, { ret: 0, get_updates_buf: 'previous-cursor' }, { ret: 0, errcode: -14 })
    const first = await beginLogin(signal)
    const initial = await first.poll(signal)
    expect(initial.status).toBe('pairing')
    expect(await first.poll(signal)).toEqual(initial)
    expect(await first.poll(signal)).toEqual({ status: 'expired' })
    reply(qr, { ...confirmed, bot_token: 'new-token', ilink_bot_id: 'bot-b' }, { ret: 0, msgs: [] })
    const next = await beginLogin(signal)
    const fresh = await next.poll(signal)
    expect(fresh.status).toBe('pairing')
    expect(fresh).not.toEqual(initial)
    expect(await next.poll(signal)).toEqual(fresh)
    expect(last().body).toMatchObject({ get_updates_buf: '' })
    expect(last().headers.Authorization).toBe('Bearer new-token')
    expect(await first.poll(signal)).toEqual({ status: 'expired' })
  })

  it('drops a late matching update when the entire session was cancelled and stops at the deadline', async () => {
    const { beginLogin, signal, request, reply } = setup()
    const session = new AbortController()
    reply(qr, confirmed)
    const handle = await beginLogin(session.signal)
    const pairing = await handle.poll(signal)
    if (pairing.status !== 'pairing')
      throw new Error('pairing expected')
    const pending = Promise.withResolvers<Response>()
    request.mockReturnValueOnce(pending.promise)
    const result = handle.poll(signal)
    session.abort()
    expect(request.mock.calls.at(-1)![1].signal.aborted).toBe(true)
    pending.resolve(Response.json({ ret: 0, msgs: [direct(pairing.pairingCode)] }))
    expect(await result).toEqual({ status: 'expired' })
    expect(await handle.poll(signal)).toEqual({ status: 'expired' })
    reply(qr)
    const fresh = await beginLogin(signal)
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse(fresh.expiresAt))
    expect(await fresh.poll(signal)).toEqual({ status: 'expired' })
    expect(request).toHaveBeenCalledTimes(4)
  })

  it('sanitizes login failures and does not start another request after a long-poll timeout', async () => {
    const { beginLogin, signal, request, reply } = setup()
    request.mockRejectedValueOnce(new Error(`${origin} ${confirmed.bot_token}`))
    await expect(beginLogin(signal)).rejects.toThrow(/^MESSAGE_CHANNEL_LOGIN_FAILED$/)
    reply(qr)
    const handle = await beginLogin(signal)
    const deadline = new AbortController()
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal)
    request.mockImplementationOnce(async () => {
      deadline.abort()
      throw new Error('remote error')
    })
    expect(await handle.poll(signal)).toEqual({ status: 'waiting' })
    expect(timeout).toHaveBeenCalledWith(35_000)
    expect(request).toHaveBeenCalledTimes(3)
  })
})

describe('iLink delivery', () => {
  it('never sends a proactive message without paired context or with an override', async () => {
    const { send, request, signal } = setup()
    for (const input of [
      { credential: { ...credential, contextToken: '' }, plan },
      { credential: { ...credential, token: 'bad\nheader' }, plan },
      { credential, plan, chatId: 'other' },
      { credential, plan: { ...plan, body: { ...plan.body, to_user_id: 'other' } } },
    ]) {
      expect((await send(input, signal)).status).toBe('blocked')
    }
    expect(request).not.toHaveBeenCalled()
  })

  it('recognizes expiry from either business field or auth HTTP status; requires explicit success otherwise', async () => {
    const { send, request, reply, signal } = setup()
    reply({ ret: -14 }, { ret: 0, errcode: -14 })
    request.mockResolvedValueOnce(new Response(null, { status: 401 }))
    for (let i = 0; i < 3; i++)
      expect(await send({ credential, plan }, signal)).toEqual({ status: 'blocked', code: 'WEIXIN_SESSION_EXPIRED' })
    reply({ ret: 0, errcode: 7, errmsg: 'private-token' }, { ret: 7 }, { errcode: 0 }, { ret: '0' })
    for (const status of ['failed', 'failed', 'unknown', 'unknown']) {
      const result = await send({ credential, plan }, signal)
      expect(result.status).toBe(status)
      expect(JSON.stringify(result)).not.toContain('private-token')
    }
    expect(request).toHaveBeenCalledTimes(7)
  })
})
