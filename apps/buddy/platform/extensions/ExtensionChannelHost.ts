import type { ExtensionMessageChannelPlan, ExtensionMessageChannelProvider, MessageChannelProtocol } from '../../shared/extensions/extensionMessageChannels'
import type { InstalledExtension } from './ExtensionPackageStore'
import type { ExtensionHost } from './ExtensionService'
import { randomUUID } from 'node:crypto'
import { Emitter } from '../../shared/events/Emitter'
import { ExtensionInvocationQueue } from '../../shared/extensions/ExtensionInvocationQueue'
import { messageChannelConcurrency, messageChannelTextSchema, validateMessageChannelPlan } from '../../shared/extensions/extensionMessageChannels'

export type MessageChannelChange = 'installed' | 'promoted' | 'uninstalled' | 'enabled' | 'disabled' | 'revoked' | 'failed' | 'restarted'
type Revoke = (extensionId: string) => Promise<void>
type Activate = (extensionId: string, verify: () => void) => Promise<{ host: ExtensionHost, signal: AbortSignal, assertCurrent: () => void }>

// Activation can wait for a package mutation or another user. Cancel this waiter, not their shared host.
function waitForActivation<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const cancel = () => reject(signal.reason)
    signal.addEventListener('abort', cancel, { once: true })
    if (signal.aborted)
      cancel()
    void pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel))
  })
}

/** Grants belong to installed channel declarations, independent of idle sandbox recycling. */
export class ExtensionChannelHost {
  readonly #grants = new Map<string, { revision: string, abort: AbortController, generations: Map<string, { token: string, protocol: MessageChannelProtocol }> }>()
  readonly #changes = new Emitter<{ extensionId: string, reason: MessageChannelChange }>(() => console.error('EXTENSION_CHANNEL_OBSERVER_FAILED'))
  readonly #capacity = new ExtensionInvocationQueue({ concurrent: 8, concurrentPerExtension: messageChannelConcurrency, queued: 128 })
  #revoke?: Revoke

  readonly onDidChange = (listener: (extensionId: string, reason: MessageChannelChange) => void) => this.#changes.event(({ extensionId, reason }) => listener(extensionId, reason))

  readonly bindRevocation = (revoke: Revoke) => {
    if (this.#revoke)
      throw new Error('EXTENSION_MESSAGE_CHANNEL_ALREADY_BOUND')
    this.#revoke = revoke
    return { dispose: () => {
      if (this.#revoke === revoke)
        this.#revoke = undefined
    } }
  }

  // Runs inside the installation mutation lock. The credential owner must not re-enter it.
  readonly revoke = async (extensionId: string) => {
    this.#invalidate(extensionId)
    if (!this.#revoke)
      throw new Error('EXTENSION_MESSAGE_CHANNEL_REVOCATION_UNAVAILABLE')
    await this.#revoke(extensionId)
  }

  changed(extensionId: string, reason: MessageChannelChange): void {
    this.#invalidate(extensionId)
    this.#changes.fire({ extensionId, reason })
  }

  #invalidate(id: string): void {
    this.#grants.get(id)?.abort.abort()
    this.#grants.delete(id)
  }

  list(installed: Readonly<Record<string, InstalledExtension>>, available: (extensionId: string) => boolean): ExtensionMessageChannelProvider[] {
    const providers: ExtensionMessageChannelProvider[] = []
    for (const [extensionId, { current: { manifest, revision }, enabled }] of Object.entries(installed)) {
      const channels = manifest.contributes.messageChannels
      if (!channels)
        continue
      let grant = this.#grants.get(extensionId)
      if (!grant || grant.revision !== revision) {
        grant?.abort.abort()
        grant = { revision, abort: new AbortController(), generations: new Map(channels.map(channel => [channel.id, { token: randomUUID(), protocol: channel.protocol }])) }
        this.#grants.set(extensionId, grant)
      }
      const usable = enabled && available(extensionId)
      for (const channel of channels) {
        providers.push({ ...channel, extensionId, extensionName: manifest.name, version: manifest.version, revision, generation: grant.generations.get(channel.id)!.token, enabled, available: usable })
      }
    }
    return providers
  }

  async format(provider: ExtensionMessageChannelProvider, text: string, signal: AbortSignal, activate: Activate): Promise<ExtensionMessageChannelPlan> {
    signal.throwIfAborted()
    if (!messageChannelTextSchema.safeParse(text).success)
      throw new Error('EXTENSION_MESSAGE_CHANNEL_INVALID_TEXT')
    const { extensionId, id, protocol, revision, generation } = provider
    const grant = this.#grants.get(extensionId)
    const identity = grant?.generations.get(id)
    if (!grant || !identity || grant.revision !== revision || identity.token !== generation || identity.protocol !== protocol)
      throw new Error('EXTENSION_MESSAGE_CHANNEL_UNAVAILABLE')
    const scope = AbortSignal.any([signal, grant.abort.signal])
    const invocationId = randomUUID()
    const release = await this.#capacity.acquire(extensionId, invocationId, scope)
    try {
      scope.throwIfAborted()
      const owner = await waitForActivation(activate(extensionId, () => scope.throwIfAborted()), scope)
      const abort = AbortSignal.any([scope, owner.signal, AbortSignal.timeout(5000)])
      abort.throwIfAborted()
      owner.assertCurrent()
      const cancel = () => {
        void owner.host.call('channel.cancel', { invocationId }, AbortSignal.timeout(1000)).catch(() => {})
      }
      abort.addEventListener('abort', cancel, { once: true })
      try {
        const result = await owner.host.call('channel.format', { invocationId, protocol, text }, abort)
        abort.throwIfAborted()
        owner.assertCurrent()
        return validateMessageChannelPlan(result, protocol, text)
      }
      finally {
        abort.removeEventListener('abort', cancel)
      }
    }
    finally {
      release()
    }
  }

  dispose(): void {
    for (const id of this.#grants.keys()) this.#invalidate(id)
    this.#changes.dispose()
    this.#revoke = undefined
  }
}
