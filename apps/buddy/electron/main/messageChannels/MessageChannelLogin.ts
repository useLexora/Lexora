import type { ExtensionMessageChannelProvider } from '../../../shared/extensions/extensionMessageChannels'
import type { BeginMessageLogin, MessageChannelConnection, MessageLogin } from '../../../shared/messageChannels/messageChannelApi'
import type { LoginHandle, MessageChannelCredential, MessageChannelTransport } from './MessageChannelTransport'
import { randomUUID } from 'node:crypto'
import { messageChannelRequests, messageLoginSchema } from '../../../shared/messageChannels/messageChannelApi'

interface LoginPorts {
  transport: Pick<MessageChannelTransport, 'beginLogin'>
  authorize: (input: BeginMessageLogin, signal: AbortSignal) => Promise<ExtensionMessageChannelProvider>
  check: (provider: ExtensionMessageChannelProvider, signal: AbortSignal) => Promise<void>
  connect: (input: BeginMessageLogin, provider: ExtensionMessageChannelProvider, credential: MessageChannelCredential, signal: AbortSignal) => Promise<MessageChannelConnection>
}

interface Login {
  sessionId: string
  input: BeginMessageLogin
  abort: AbortController
  ready?: { provider: ExtensionMessageChannelProvider, handle: LoginHandle, timer: NodeJS.Timeout }
  polling?: boolean
  committing?: Promise<MessageChannelConnection>
}

/** A single foreground setup session. No timer polls a platform or keeps a plugin alive. */
export class MessageChannelLogin {
  readonly #ports: LoginPorts
  #active?: Login

  constructor(ports: LoginPorts) {
    this.#ports = ports
  }

  async begin(input: BeginMessageLogin): Promise<MessageLogin> {
    this.stop()
    const login: Login = { input, sessionId: randomUUID(), abort: new AbortController() }
    this.#active = login
    const { signal } = login.abort
    try {
      const provider = await this.#ports.authorize(input, signal)
      signal.throwIfAborted()
      const handle = await this.#ports.transport.beginLogin(signal)
      await this.#ports.check(provider, signal)
      const { qrCode, expiresAt } = handle
      const session = messageLoginSchema.parse({ sessionId: login.sessionId, status: 'waiting', expiresAt, qrCode })
      const lifetime = Date.parse(expiresAt) - Date.now()
      if (lifetime <= 0 || signal.aborted)
        throw new Error('MESSAGE_CHANNEL_LOGIN_EXPIRED')
      const timer = setTimeout(() => this.#finish(login), lifetime)
      timer.unref()
      login.ready = { provider, handle, timer }
      return session
    }
    catch {
      this.#finish(login)
      throw new Error('MESSAGE_CHANNEL_LOGIN_FAILED')
    }
  }

  async poll(input: { sessionId: string, verifyCode?: string }): Promise<MessageLogin> {
    const parsed = messageChannelRequests.pollLogin.input.safeParse(input)
    if (!parsed.success)
      throw new Error('MESSAGE_CHANNEL_LOGIN_INVALID')
    const { sessionId, verifyCode } = parsed.data
    const login = this.#active
    if (!login?.ready || login.sessionId !== sessionId)
      return { sessionId, status: 'expired', expiresAt: new Date().toISOString() }
    if (login.polling)
      throw new Error('MESSAGE_CHANNEL_LOGIN_BUSY')
    login.polling = true
    const { provider, handle } = login.ready
    const { expiresAt } = handle
    const { signal } = login.abort
    const result = (status: MessageLogin['status']): MessageLogin => ({ sessionId, status, expiresAt })
    try {
      await this.#ports.check(provider, signal)
      if (Date.parse(expiresAt) <= Date.now()) {
        this.#finish(login)
        return result('expired')
      }
      const update = await handle.poll(signal, verifyCode)
      await this.#ports.check(provider, signal)
      if (Date.parse(expiresAt) <= Date.now()) {
        this.#finish(login)
        return result('expired')
      }
      if (update.status === 'connected') {
        login.committing = this.#ports.connect(login.input, provider, update.credential, signal)
        const { connectionId } = await login.committing
        this.#finish(login)
        return { ...result('connected'), connectionId }
      }
      if (update.status === 'failed' || update.status === 'expired')
        this.#finish(login)
      return update.status === 'pairing' ? { ...result('pairing'), pairingCode: update.pairingCode } : result(update.status)
    }
    catch {
      const status = Date.parse(expiresAt) <= Date.now() ? 'expired' : signal.aborted ? 'cancelled' : 'failed'
      this.#finish(login)
      return result(status)
    }
    finally {
      login.polling = false
    }
  }

  async cancel(sessionId: string) {
    const login = this.#active
    if (!login || login.sessionId !== sessionId)
      return false
    this.#finish(login)
    // A submitted atomic rename wins the race; do not claim to have cancelled a committed login.
    return login.committing ? login.committing.then(() => false, () => true) : true
  }

  stop(matches: (input: BeginMessageLogin) => boolean = () => true) {
    if (this.#active && matches(this.#active.input))
      this.#finish(this.#active)
  }

  #finish(login: Login) {
    if (this.#active === login)
      this.#active = undefined
    if (login.ready)
      clearTimeout(login.ready.timer)
    login.abort.abort()
    login.ready = undefined
  }
}
