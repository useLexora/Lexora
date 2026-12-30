import type { ExtensionService } from '../../../platform/extensions/ExtensionService'
import type { ExtensionMessageChannelProvider } from '../../../shared/extensions/extensionMessageChannels'
import type { BeginMessageLogin, MessageChannelHost as HostPort, MessageChannelSnapshot, MessageSend, MessageSendReceipt, MessageTargetRef, SaveMessageConnection, SaveMessageTarget } from '../../../shared/messageChannels/messageChannelApi'
import type { MessageChannelCredential, MessageChannelTransport } from './MessageChannelTransport'
import type { MessageChannelVault, StoredConnection, StoredTarget } from './MessageConnectionStore'
import { randomUUID } from 'node:crypto'
import { Emitter } from '../../../shared/events/Emitter'
import { validateMessageChannelPlan } from '../../../shared/extensions/extensionMessageChannels'
import { messageSendReceiptSchema, messageSendSchema, saveMessageConnectionSchema, saveMessageTargetSchema } from '../../../shared/messageChannels/messageChannelApi'
import { MessageChannelLogin } from './MessageChannelLogin'
import { messageChannelCredentialSchema } from './MessageChannelTransport'
import { findTarget, MessageConnectionStore, providerId, publicConnection, publicTarget } from './MessageConnectionStore'

interface HostOptions {
  home: string
  vault: MessageChannelVault
  extensions: Pick<ExtensionService, 'listMessageChannels' | 'formatMessageChannel' | 'onDidChangeMessageChannels' | 'bindMessageChannelRevocation'>
  transport: MessageChannelTransport
  prepared?: Promise<void>
  getLanguage?: () => string
  isDesktopVisible?: () => boolean
}

interface Activity {
  abort: AbortController
  foreground: boolean
  providerId?: string
  connectionId?: string
  targetId?: string
}

function requireConnection(connections: StoredConnection[], connectionId: string) {
  const connection = connections.find(item => item.connectionId === connectionId)
  if (!connection)
    throw new Error('MESSAGE_CHANNEL_CONNECTION_NOT_FOUND')
  return connection
}

function previousConnection(connections: StoredConnection[], input: BeginMessageLogin, provider: ExtensionMessageChannelProvider) {
  if (!input.connectionId)
    return
  const current = requireConnection(connections, input.connectionId)
  if (current.providerId !== providerId(provider) || current.protocol !== provider.protocol)
    throw new Error('MESSAGE_CHANNEL_CONNECTION_MISMATCH')
  return current
}

export class MessageChannelHost implements HostPort {
  readonly #options: HostOptions
  readonly #store: MessageConnectionStore
  readonly #changed = new Emitter<void>(() => {})
  readonly #activities = new Set<Activity>()
  readonly #subscriptions: { dispose: () => void }[]
  readonly #login: MessageChannelLogin
  #disposed = false
  #maintenance = false

  constructor(options: HostOptions) {
    this.#options = options
    this.#store = new MessageConnectionStore(options.home, options.vault)
    this.#login = new MessageChannelLogin({
      transport: options.transport,
      authorize: async (input, signal) => {
        this.#assertForeground()
        const provider = await this.#provider(input.providerId, signal)
        if (provider.protocol !== 'weixin-ilink' || options.vault.safeStorageAvailable?.() === false)
          throw new Error('MESSAGE_CHANNEL_LOGIN_UNAVAILABLE')
        await this.#store.use((connections) => {
          previousConnection(connections, input, provider)
        })
        return provider
      },
      check: async (provider, signal) => {
        this.#assertForeground()
        await this.#check(provider, signal)
      },
      connect: (input, provider, credential, signal) => this.#connect(input, provider, credential, signal),
    })
    this.#subscriptions = [
      options.extensions.bindMessageChannelRevocation(async (extensionId) => {
        this.#stopProvider(extensionId)
        if (await this.#store.revoke(extensionId))
          this.#changed.fire()
      }),
      options.extensions.onDidChangeMessageChannels((extensionId) => {
        this.#stopProvider(extensionId)
        this.#changed.fire()
      }),
    ]
  }

  subscribeChanged(listener: () => void) {
    return this.#changed.event(() => listener()).dispose
  }

  async list(): Promise<MessageChannelSnapshot> {
    const providers = await this.#providers()
    return this.#store.use((connections) => {
      this.#assertAvailable()
      return {
        providers: [...providers.values()].map(provider => ({ providerId: providerId(provider), extensionId: provider.extensionId, protocol: provider.protocol, name: provider.name })),
        connections: connections.map(connection => this.#describe(connection, providers.get(connection.providerId))),
        targets: connections.flatMap(connection => connection.targets.map(target => publicTarget(connection, target))),
      }
    })
  }

  async resolveTargets({ targets }: { targets: MessageTargetRef[] }, signal?: AbortSignal) {
    signal?.throwIfAborted()
    const snapshot = await this.list()
    signal?.throwIfAborted()
    const ready = new Set(snapshot.connections.filter(connection => connection.status === 'ready').map(connection => connection.connectionId))
    return targets.flatMap(ref => snapshot.targets.filter(target => ready.has(target.connectionId) && target.targetId === ref.targetId && target.bindingId === ref.bindingId))
  }

  async saveConnection(raw: SaveMessageConnection) {
    this.#assertForeground()
    const input = saveMessageConnectionSchema.safeParse(raw).data
    if (!input)
      throw new Error('MESSAGE_CHANNEL_INVALID_CONNECTION')
    const { providerId: id, connectionId, name, ...secret } = input
    const credential = messageChannelCredentialSchema.safeParse(secret).data
    if (!credential)
      throw new Error('MESSAGE_CHANNEL_INVALID_CREDENTIAL')
    const activity: Activity = { abort: new AbortController(), foreground: true, providerId: id, connectionId }
    this.#activities.add(activity)
    try {
      const { signal } = activity.abort
      const provider = await this.#provider(id, signal)
      return await this.#connect({ providerId: id, connectionId, name }, provider, credential, signal)
    }
    finally {
      this.#activities.delete(activity)
    }
  }

  async setEnabled({ connectionId, enabled }: { connectionId: string, enabled: boolean }) {
    this.#assertAvailable()
    const providers = enabled ? await this.#providers() : undefined
    return this.#store.use(async (connections, commit) => {
      this.#assertAvailable()
      const connection = requireConnection(connections, connectionId)
      const provider = providers?.get(connection.providerId)
      const changed = connection.enabled !== enabled
      connection.enabled = enabled
      const projected = this.#describe(connection, provider)
      if (enabled && projected.status !== 'ready')
        throw new Error('MESSAGE_CHANNEL_UNAVAILABLE')
      if (changed) {
        if (enabled)
          connection.enabledSince = new Date().toISOString()
        await commit()
        this.#invalidate(connectionId)
      }
      return enabled ? projected : { ...projected, status: 'disabled' as const }
    })
  }

  async removeConnection({ connectionId }: { connectionId: string }) {
    this.#assertAvailable()
    return this.#store.use(async (connections, commit) => {
      this.#assertAvailable()
      const index = connections.findIndex(connection => connection.connectionId === connectionId)
      if (index < 0)
        return false
      connections.splice(index, 1)
      await commit()
      this.#invalidate(connectionId)
      return true
    })
  }

  async saveTarget(raw: SaveMessageTarget) {
    const input = saveMessageTargetSchema.safeParse(raw).data
    if (!input)
      throw new Error('MESSAGE_CHANNEL_INVALID_TARGET')
    const { connectionId, targetId, name } = input
    const chatId = this.#options.transport.validateChatId(input.chatId)
    const providers = await this.#providers()
    return this.#store.use(async (connections, commit) => {
      this.#assertAvailable()
      const connection = requireConnection(connections, connectionId)
      if (connection.protocol !== 'telegram-bot' || this.#describe(connection, providers.get(connection.providerId)).status !== 'ready')
        throw new Error('MESSAGE_CHANNEL_UNAVAILABLE')
      const current = connection.targets.find(target => target.targetId === targetId)
      if ((targetId && !current) || connection.targets.some(target => target.chatId === chatId && target !== current))
        throw new Error('MESSAGE_CHANNEL_INVALID_TARGET')
      const target: StoredTarget = { name, chatId, targetId: current?.targetId ?? randomUUID(), bindingId: randomUUID() }
      if (current)
        Object.assign(current, target)
      else
        connection.targets.push(target)
      await commit()
      this.#invalidate(connectionId, target.targetId)
      return publicTarget(connection, target)
    })
  }

  async removeTarget(ref: MessageTargetRef) {
    this.#assertAvailable()
    return this.#store.use(async (connections, commit) => {
      this.#assertAvailable()
      const match = findTarget(connections, ref)
      if (!match)
        return false
      const { connection, target } = match
      connection.targets.splice(connection.targets.indexOf(target), 1)
      await commit()
      this.#invalidate(connection.connectionId, target.targetId)
      return true
    })
  }

  beginLogin(input: BeginMessageLogin) {
    return this.#login.begin(input)
  }

  pollLogin(input: { sessionId: string, verifyCode?: string }) {
    return this.#login.poll(input)
  }

  cancelLogin({ sessionId }: { sessionId: string }) {
    return this.#login.cancel(sessionId)
  }

  test(target: MessageTargetRef) {
    const text = this.#options.getLanguage?.().startsWith('zh') ? 'Lexora 测试消息' : 'Lexora test message'
    return this.#dispatch(target, text)
  }

  async send(raw: MessageSend, signal?: AbortSignal): Promise<MessageSendReceipt> {
    const input = messageSendSchema.safeParse(raw).data
    if (!input)
      return { status: 'failed', code: 'INVALID_MESSAGE' }
    return this.#dispatch(input.target, input.title ? `${input.title}\n${input.text}` : input.text, { createdAt: input.createdAt, signal })
  }

  detachDesktop() {
    this.#login.stop()
    this.#abort(activity => activity.foreground)
  }

  async withStoppedStorage<T>(operation: () => Promise<T>) {
    this.#assertAvailable()
    this.#maintenance = true
    try {
      this.#login.stop()
      this.#abort(() => true)
      await this.#store.drain()
      return await operation()
    }
    finally {
      this.#store.resetInventory()
      await this.#store.flushExpirations()
      this.#maintenance = false
    }
  }

  async dispose() {
    this.#disposed = true
    this.#login.stop()
    this.#abort(() => true)
    for (const subscription of this.#subscriptions)
      subscription.dispose()
    this.#changed.dispose()
    await this.#store.drain()
    await this.#store.flushExpirations()
  }

  #assertForeground() {
    this.#assertAvailable()
    if (this.#options.isDesktopVisible?.() === false) {
      this.detachDesktop()
      throw new Error('MESSAGE_CHANNEL_CANCELLED')
    }
  }

  #assertAvailable() {
    if (this.#disposed || this.#maintenance)
      throw new Error('MESSAGE_CHANNELS_UNAVAILABLE')
  }

  async #providers() {
    this.#assertAvailable()
    try {
      await this.#options.prepared
      const providers = await this.#options.extensions.listMessageChannels()
      this.#assertAvailable()
      return new Map(providers.filter(provider => provider.enabled && provider.available).map(provider => [providerId(provider), provider]))
    }
    catch {
      throw new Error('MESSAGE_CHANNELS_UNAVAILABLE')
    }
  }

  async #provider(id: string, signal: AbortSignal) {
    if (signal.aborted)
      throw new Error('MESSAGE_CHANNEL_CANCELLED')
    const provider = (await this.#providers()).get(id)
    if (!provider || signal.aborted)
      throw new Error('MESSAGE_CHANNEL_UNAVAILABLE')
    return provider
  }

  async #check(provider: ExtensionMessageChannelProvider, signal: AbortSignal) {
    const current = await this.#provider(providerId(provider), signal)
    if (current.generation !== provider.generation || current.revision !== provider.revision || current.protocol !== provider.protocol)
      throw new Error('MESSAGE_CHANNEL_UNAVAILABLE')
  }

  #describe(connection: StoredConnection, provider?: ExtensionMessageChannelProvider) {
    const result = publicConnection(connection, provider)
    if (this.#store.expirationPending(connection.connectionId)) {
      result.status = 'expired'
      result.enabled = false
    }
    return result
  }

  #connect(input: BeginMessageLogin, provider: ExtensionMessageChannelProvider, credential: MessageChannelCredential, signal: AbortSignal) {
    return this.#store.use(async (connections, commit) => {
      this.#assertAvailable()
      if (signal.aborted || provider.protocol !== credential.protocol || providerId(provider) !== input.providerId)
        throw new Error('MESSAGE_CHANNEL_UNAVAILABLE')
      const current = previousConnection(connections, input, provider)
      const { name } = input
      const connection: StoredConnection = {
        connectionId: current?.connectionId ?? randomUUID(),
        providerId: input.providerId,
        protocol: provider.protocol,
        revision: provider.revision,
        name,
        enabled: current?.credential ? current.enabled : true,
        credential,
        targets: provider.protocol === 'telegram-bot'
          ? (current?.targets ?? []).map(target => ({ ...target, bindingId: randomUUID() }))
          : [{ name, targetId: current?.targets[0]?.targetId ?? randomUUID(), bindingId: randomUUID() }],
      }
      if (current)
        connections[connections.indexOf(current)] = connection
      else
        connections.push(connection)
      await commit(signal)
      this.#abort(activity => activity.connectionId === connection.connectionId && !!activity.targetId)
      this.#changed.fire()
      return publicConnection(connection, provider)
    })
  }

  async #dispatch(ref: MessageTargetRef, text: string, delivery?: { createdAt: string, signal?: AbortSignal }): Promise<MessageSendReceipt> {
    const activity: Activity = { abort: new AbortController(), foreground: !delivery, targetId: ref.targetId }
    const signal = delivery?.signal ? AbortSignal.any([activity.abort.signal, delivery.signal]) : activity.abort.signal
    let submitted = false
    this.#activities.add(activity)
    try {
      if (delivery)
        this.#assertAvailable()
      else
        this.#assertForeground()
      signal.throwIfAborted()
      // Bind the cancellation scope before invoking untrusted code. The formatter receives
      // only the exact text, never chat IDs, credentials, or Core delivery identifiers.
      const providerKey = await this.#store.use((connections) => {
        const match = findTarget(connections, ref)
        if (!match || !match.connection.enabled || !match.connection.credential || this.#store.expirationPending(match.connection.connectionId))
          throw new Error('MESSAGE_CHANNEL_UNAVAILABLE')
        const { providerId, connectionId, protocol, revision, enabledSince } = match.connection
        // Preserve reusable targets across pause, never the queue accumulated before resume.
        // Events may be coalesced; a timestamp in the same millisecond is not provably newer.
        if (delivery && enabledSince && Date.parse(delivery.createdAt) <= Date.parse(enabledSince))
          return
        Object.assign(activity, { providerId, connectionId })
        return { providerId, connectionId, protocol, revision }
      })
      if (!providerKey)
        return { status: 'blocked', code: 'DELIVERY_BEFORE_RESUME' }
      const provider = await this.#provider(providerKey.providerId, signal)
      if (provider.protocol !== providerKey.protocol || provider.revision !== providerKey.revision)
        return { status: 'blocked', code: 'INVALID_BINDING' }
      const formatted = await this.#options.extensions.formatMessageChannel(provider, text, signal)
      const plan = validateMessageChannelPlan(formatted, provider.protocol, text)
      await this.#check(provider, signal)
      const destination = await this.#store.use((connections) => {
        const match = findTarget(connections, ref)
        if (!match?.connection.credential || this.#describe(match.connection, provider).status !== 'ready')
          throw new Error('MESSAGE_CHANNEL_UNAVAILABLE')
        return { credential: match.connection.credential, chatId: match.target.chatId }
      })
      signal.throwIfAborted()
      submitted = true
      const receipt = messageSendReceiptSchema.parse(await this.#options.transport.send({ ...destination, plan }, signal))
      await this.#check(provider, signal)
      // Each committed binding change synchronously aborts its activity. Drain competing
      // writes before accepting the receipt, without decrypting the vault a third time.
      await this.#store.drain()
      signal.throwIfAborted()
      if (provider.protocol === 'weixin-ilink' && receipt.status === 'blocked' && receipt.code === 'WEIXIN_SESSION_EXPIRED') {
        const persisted = this.#store.expire(providerKey.connectionId, ref)
        this.#invalidate(providerKey.connectionId)
        if (!await persisted)
          return { status: 'blocked', code: 'WEIXIN_SESSION_EXPIRED_UNSAVED' }
      }
      return receipt
    }
    catch {
      if (submitted)
        return { status: 'unknown', code: 'DELIVERY_UNKNOWN' }
      return { status: 'blocked', code: signal.aborted ? 'CANCELLED' : 'MESSAGE_CHANNEL_UNAVAILABLE' }
    }
    finally {
      this.#activities.delete(activity)
    }
  }

  #invalidate(connectionId: string, targetId?: string) {
    this.#abort(activity => activity.connectionId === connectionId && (!targetId || activity.targetId === targetId))
    if (!targetId)
      this.#login.stop(input => input.connectionId === connectionId)
    this.#changed.fire()
  }

  #stopProvider(extensionId: string) {
    this.#abort(activity => !!activity.providerId?.startsWith(`${extensionId}:`))
    this.#login.stop(input => input.providerId.startsWith(`${extensionId}:`))
  }

  #abort(matches: (activity: Activity) => boolean) {
    for (const activity of this.#activities) {
      if (matches(activity)) {
        this.#activities.delete(activity)
        activity.abort.abort()
      }
    }
  }
}
