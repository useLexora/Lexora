import type { BeginMessageLogin, MessageChannelApi, MessageLogin } from '@buddy-shared/messageChannels/messageChannelApi'
import { onScopeDispose, shallowRef } from 'vue'

type LoginApi = Pick<MessageChannelApi, 'beginLogin' | 'pollLogin' | 'cancelLogin'>

export function useChannelLogin(api: LoginApi, connected: (connectionId: string) => void) {
  const step = shallowRef<MessageLogin['status']>()
  const qrCode = shallowRef('')
  const pairingCode = shallowRef('')
  const verifyCode = shallowRef('')
  const busy = shallowRef(false)
  let sessionId: string | undefined
  let deadline: ReturnType<typeof setTimeout> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let revision = 0

  function cancel(id: string) {
    void api.cancelLogin({ sessionId: id }).catch(() => {})
  }

  function stop(status?: MessageLogin['status']) {
    revision++
    clearTimeout(timer)
    clearTimeout(deadline)
    if (sessionId)
      cancel(sessionId)
    sessionId = undefined
    qrCode.value = pairingCode.value = verifyCode.value = ''
    busy.value = false
    step.value = status
  }
  onScopeDispose(() => stop())

  function update(next: MessageLogin) {
    if (next.sessionId !== sessionId)
      return stop('failed')
    if (next.status === 'connected') {
      sessionId = undefined
      stop(next.connectionId ? 'connected' : 'failed')
      if (next.connectionId)
        connected(next.connectionId)
      return
    }
    if (next.status === 'failed' || next.status === 'expired' || next.status === 'cancelled')
      return stop(next.status)
    if (Date.parse(next.expiresAt) <= Date.now())
      return stop('expired')
    // Only beginLogin supplies the QR payload. Never interpret it as an image URL.
    qrCode.value = next.status === 'waiting' ? next.qrCode ?? qrCode.value : ''
    pairingCode.value = next.pairingCode ?? ''
    // A version 40 QR at error correction level M holds at most 2331 bytes.
    if ((next.status === 'waiting' && (!qrCode.value || new TextEncoder().encode(qrCode.value).length > 2331))
      || (next.status === 'pairing' && !pairingCode.value)) {
      return stop('failed')
    }
    step.value = next.status
    busy.value = false
    if (next.status !== 'need_verifycode')
      timer = setTimeout(() => void poll(), 1000)
  }

  async function poll() {
    if (!sessionId || busy.value)
      return
    const current = revision
    const verifyCodeValue = verifyCode.value
    if (step.value === 'need_verifycode' && !/^\d{1,16}$/.test(verifyCodeValue))
      return
    busy.value = true
    verifyCode.value = ''
    try {
      const next = await api.pollLogin(verifyCodeValue ? { sessionId, verifyCode: verifyCodeValue } : { sessionId })
      if (current === revision)
        update(next)
    }
    catch {
      if (current === revision)
        stop('failed')
    }
  }

  async function begin(input: BeginMessageLogin) {
    if (busy.value || sessionId)
      return
    const current = ++revision
    busy.value = true
    step.value = undefined
    try {
      const login = await api.beginLogin(input)
      if (current !== revision)
        return cancel(login.sessionId)
      sessionId = login.sessionId
      deadline = setTimeout(stop, Date.parse(login.expiresAt) - Date.now(), 'expired')
      update(login)
    }
    catch {
      if (current === revision)
        stop('failed')
    }
  }

  function verify() {
    if (step.value === 'need_verifycode')
      void poll()
  }
  return { step, qrCode, pairingCode, verifyCode, busy, begin, verify, stop }
}
