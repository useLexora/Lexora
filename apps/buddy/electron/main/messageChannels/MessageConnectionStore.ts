import type { ExtensionMessageChannelProvider } from '../../../shared/extensions/extensionMessageChannels'
import type { MessageChannelConnection, MessageChannelTarget, MessageTargetRef } from '../../../shared/messageChannels/messageChannelApi'
import type { CredentialVault } from '../secrets/CredentialVault'
import { randomUUID } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { messageChannelConnectionSchema, saveMessageTargetSchema } from '../../../shared/messageChannels/messageChannelApi'
import { credentialFileName } from '../secrets/credentialFile'
import { messageChannelCredentialSchema } from './MessageChannelTransport'

const namespace = 'message-channels'
const key = 'connections'
const targetSchema = z.object({
  targetId: z.uuid(),
  bindingId: z.uuid(),
  name: saveMessageTargetSchema.shape.name,
  chatId: saveMessageTargetSchema.shape.chatId.optional(),
}).strict()
const connectionSchema = messageChannelConnectionSchema.omit({ status: true }).extend({
  connectionId: z.uuid(),
  revision: z.string().min(1),
  enabledSince: z.iso.datetime().optional(),
  credential: messageChannelCredentialSchema.nullable(),
  targets: z.array(targetSchema),
}).refine(connection => (!connection.credential || connection.credential.protocol === connection.protocol)
  && (connection.protocol === 'telegram-bot'
    ? connection.targets.every(target => !!target.chatId)
    : connection.targets.length <= 1 && connection.targets.every(target => !target.chatId)))
const storedSchema = z.object({ version: z.literal(1), connections: z.array(connectionSchema) }).strict().refine(({ connections }) => {
  const targets = connections.flatMap(connection => connection.targets)
  return new Set(connections.map(connection => connection.connectionId)).size === connections.length
    && new Set(targets.map(target => target.targetId)).size === targets.length
    && new Set(targets.map(target => target.bindingId)).size === targets.length
})

export type StoredConnection = z.infer<typeof connectionSchema>
export type StoredTarget = z.infer<typeof targetSchema>
export type MessageChannelVault = Pick<CredentialVault, 'read' | 'write' | 'safeStorageAvailable'>

export function providerId(provider: ExtensionMessageChannelProvider) {
  return `${provider.extensionId}:${provider.id}`
}

export function publicTarget(connection: StoredConnection, target: StoredTarget): MessageChannelTarget {
  const { targetId, bindingId, name } = target
  return { connectionId: connection.connectionId, targetId, bindingId, name }
}

export function publicConnection(connection: StoredConnection, provider: ExtensionMessageChannelProvider | undefined): MessageChannelConnection {
  const { connectionId, providerId: id, protocol, name, enabled, account } = connection
  let status: MessageChannelConnection['status'] = 'ready'
  if (!provider?.available || !provider.enabled || provider.protocol !== protocol || providerId(provider) !== id)
    status = 'unavailable'
  else if (!connection.credential || provider.revision !== connection.revision)
    status = 'expired'
  else if (!enabled)
    status = 'disabled'
  return { connectionId, providerId: id, protocol, name, enabled, status, ...(account ? { account } : {}) }
}

export function findTarget(connections: StoredConnection[], ref: MessageTargetRef) {
  for (const connection of connections) {
    const target = connection.targets.find(item => item.targetId === ref.targetId && item.bindingId === ref.bindingId)
    if (target)
      return { connection, target }
  }
}

function expireConnection(connection: StoredConnection) {
  connection.credential = null
  delete connection.account
  connection.enabled = false
  for (const target of connection.targets)
    target.bindingId = randomUUID()
}

/** One sealed file is the commit unit. Never cache its plaintext or stage credentials in settings. */
export class MessageConnectionStore {
  readonly #vault: MessageChannelVault
  readonly #path: string
  readonly #expirations = new Map<string, MessageTargetRef>()
  #tail: Promise<void> = Promise.resolve()
  #owners?: Set<string>

  constructor(home: string, vault: MessageChannelVault) {
    this.#vault = vault
    this.#path = join(home, 'secrets', namespace, credentialFileName(key))
  }

  // Never wait for an extension or a network request inside this queue. Revocation itself
  // runs under the extension mutation lock and must be able to drain preceding commits.
  use<T>(operation: (connections: StoredConnection[], commit: (signal?: AbortSignal) => Promise<void>) => Promise<T> | T): Promise<T> {
    return this.#enqueue(async () => {
      const connections = await this.#read()
      return operation(connections, async (signal) => {
        await this.#write(connections, signal)
      })
    })
  }

  expirationPending(connectionId: string) {
    return this.#expirations.has(connectionId)
  }

  async expire(connectionId: string, { targetId, bindingId }: MessageTargetRef) {
    this.#expirations.set(connectionId, { targetId, bindingId })
    await this.flushExpirations()
    return !this.expirationPending(connectionId)
  }

  async flushExpirations() {
    if (!this.#expirations.size)
      return
    await this.#enqueue(async () => {
      if (this.#expirations.size)
        await this.#read()
    }).catch(() => {}) // An unreadable vault is not evidence that the grant has disappeared.
  }

  revoke(extensionId: string): Promise<boolean> {
    return this.#enqueue(async () => {
      if (!this.#owners && !await this.#exists())
        this.#owners = new Set()
      if (this.#owners && !this.#owners.has(extensionId))
        return false
      const connections = await this.#read()
      const affected = connections.filter(connection => connection.credential && connection.providerId.startsWith(`${extensionId}:`))
      if (!affected.length)
        return false
      for (const connection of affected)
        expireConnection(connection)
      await this.#write(connections)
      return true
    })
  }

  drain() {
    return this.#tail
  }

  resetInventory() {
    this.#owners = undefined
  }

  #exists() {
    return lstat(this.#path).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT')
        throw new Error('MESSAGE_CHANNEL_STORAGE_UNAVAILABLE')
      return false
    })
  }

  #enqueue<T>(operation: () => Promise<T>) {
    const pending = this.#tail.then(operation)
    this.#tail = pending.then(() => {}, () => {})
    return pending
  }

  #remember(connections: StoredConnection[]) {
    this.#owners = new Set(connections.filter(connection => connection.credential).map(connection => connection.providerId.split(':')[0]!))
    for (const [id, ref] of this.#expirations) {
      const match = findTarget(connections, ref)
      if (!match?.connection.credential || match.connection.connectionId !== id)
        this.#expirations.delete(id)
    }
  }

  async #read() {
    let connections: StoredConnection[]
    try {
      // A fresh profile has nothing to decrypt. The vault checks keyring availability
      // before reading; never treat an existing but unreadable envelope as an empty store.
      connections = !this.#owners?.size && !await this.#exists()
        ? []
        : storedSchema.parse(await this.#vault.read(namespace, key)).connections
      this.#remember(connections)
    }
    catch {
      throw new Error('MESSAGE_CHANNEL_STORAGE_UNAVAILABLE')
    }
    // Retry a failed expiry only on real access or a lifecycle flush. Leave unrelated
    // connections usable, and keep the exact failed grant blocked while the disk is full.
    if (this.#expirations.size)
      return this.#write(connections).catch(() => connections)
    return connections
  }

  async #write(connections: StoredConnection[], signal?: AbortSignal) {
    try {
      signal?.throwIfAborted()
      const value = storedSchema.parse({ version: 1, connections })
      for (const [id, ref] of this.#expirations) {
        const match = findTarget(value.connections, ref)
        if (match?.connection.connectionId === id)
          expireConnection(match.connection)
      }
      await this.#vault.write(namespace, key, value, signal)
      this.#remember(value.connections)
      return value.connections
    }
    catch {
      throw new Error(signal?.aborted ? 'MESSAGE_CHANNEL_CANCELLED' : 'MESSAGE_CHANNEL_STORAGE_UNAVAILABLE')
    }
  }
}
