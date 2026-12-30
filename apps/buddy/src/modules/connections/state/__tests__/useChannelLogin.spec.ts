import type { MessageChannelApi, MessageLogin } from '@buddy-shared/messageChannels/messageChannelApi'
import { afterEach, expect, it, vi } from 'vitest'
import { effectScope } from 'vue'
import { useChannelLogin } from '../useChannelLogin'
import { useChannelSnapshot } from '../useChannelSnapshot'

const input = { name: 'Personal', providerId: 'plugin.wechat:private' }
const scopes: ReturnType<typeof effectScope>[] = []
afterEach(() => {
  scopes.splice(0).forEach(scope => scope.stop())
})
function setup() {
  vi.useFakeTimers()
  const scope = effectScope()
  scopes.push(scope)
  const session = { sessionId: 'session', expiresAt: new Date(Date.now() + 60000).toISOString() }
  const first: MessageLogin = { ...session, status: 'waiting', qrCode: 'https://login.invalid/short-lived' }
  const api = {
    beginLogin: vi.fn<MessageChannelApi['beginLogin']>().mockResolvedValue(first),
    pollLogin: vi.fn<MessageChannelApi['pollLogin']>(),
    cancelLogin: vi.fn<MessageChannelApi['cancelLogin']>().mockResolvedValue(true),
  }
  const connected = vi.fn()
  const login = scope.run(() => useChannelLogin(api, connected))!
  return { scope, session, first, api, connected, login }
}

it('keeps the local QR until scanning and sends a one-time code only on an explicit single submission', async () => {
  const { api, login, connected, session, first, scope } = setup()
  const challenge = Promise.withResolvers<MessageLogin>()
  api.pollLogin.mockResolvedValueOnce({ ...session, status: 'waiting' })
    .mockResolvedValueOnce({ ...session, status: 'scanned' })
    .mockResolvedValueOnce({ ...session, status: 'need_verifycode' })
    .mockReturnValueOnce(challenge.promise)
    .mockResolvedValueOnce({ ...session, status: 'connected', connectionId: 'saved' })
  await login.begin(input)
  await vi.advanceTimersByTimeAsync(1000)
  expect(login.qrCode.value).toBe(first.qrCode)
  await vi.advanceTimersByTimeAsync(1000)
  expect(login.qrCode.value).toBe('')
  expect(login.step.value).toBe('scanned')
  await vi.advanceTimersByTimeAsync(5000)
  expect(login.step.value).toBe('need_verifycode')
  login.verifyCode.value = 'not-a-code'
  login.verify()
  expect(api.pollLogin).toHaveBeenCalledTimes(3)
  login.verifyCode.value = '000024'
  login.verify()
  login.verify()
  expect(login.verifyCode.value).toBe('')
  await vi.advanceTimersByTimeAsync(35000)
  expect(api.pollLogin).toHaveBeenCalledTimes(4)
  expect(api.pollLogin).toHaveBeenLastCalledWith({ sessionId: 'session', verifyCode: '000024' })
  challenge.resolve({ ...session, status: 'pairing', pairingCode: 'PAIR' })
  await challenge.promise
  expect(login.pairingCode.value).toBe('PAIR')
  await vi.advanceTimersByTimeAsync(1000)
  expect(api.pollLogin).toHaveBeenLastCalledWith({ sessionId: 'session' })
  expect(connected).toHaveBeenCalledWith('saved')
  expect(login.pairingCode.value).toBe('')
  scope.stop()
  expect(api.cancelLogin).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

it('cancels a late login response after navigation and never renders the QR', async () => {
  const { scope, api, login, first } = setup()
  const deferred = Promise.withResolvers<MessageLogin>()
  api.beginLogin.mockReturnValueOnce(deferred.promise)
  const started = login.begin(input)
  scope.stop()
  deferred.resolve(first)
  await started
  expect(api.cancelLogin).toHaveBeenCalledWith({ sessionId: first.sessionId })
  expect(login.qrCode.value).toBe('')
  expect(vi.getTimerCount()).toBe(0)
})

it.each(['expire', 'close'])('clears codes and ignores an in-flight poll after %s', async (reason) => {
  const { api, login, connected, session, scope } = setup()
  const deferred = Promise.withResolvers<MessageLogin>()
  api.pollLogin.mockResolvedValueOnce({ ...session, status: 'pairing', pairingCode: 'TEMPORARY' }).mockReturnValueOnce(deferred.promise)
  await login.begin(input)
  await vi.advanceTimersByTimeAsync(2000)
  expect(login.pairingCode.value).toBe('TEMPORARY')
  if (reason === 'close')
    scope.stop()
  else
    await vi.advanceTimersByTimeAsync(58000)
  deferred.resolve({ ...session, status: 'connected', connectionId: 'late' })
  await deferred.promise
  expect(login.step.value).toBe(reason === 'close' ? undefined : 'expired')
  expect(login.pairingCode.value).toBe('')
  expect(connected).not.toHaveBeenCalled()
  expect(api.cancelLogin).toHaveBeenCalledExactlyOnceWith({ sessionId: 'session' })
  expect(vi.getTimerCount()).toBe(0)
})

it('coalesces invalidations during a read without showing an obsolete snapshot', async () => {
  const scope = effectScope()
  scopes.push(scope)
  const first = Promise.withResolvers<string>()
  const latest = Promise.withResolvers<string>()
  const read = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(latest.promise)
  const unsubscribe = vi.fn()
  let change!: () => void
  const state = scope.run(() => useChannelSnapshot(read, (listener) => {
    change = listener
    return unsubscribe
  }))!
  await Promise.resolve()
  change()
  change()
  first.resolve('old')
  await first.promise
  expect(state.snapshot.value).toBeUndefined()
  latest.resolve('updated')
  await latest.promise
  expect(read).toHaveBeenCalledTimes(2)
  expect(state.snapshot.value).toBe('updated')
  scope.stop()
  expect(unsubscribe).toHaveBeenCalledOnce()
})
