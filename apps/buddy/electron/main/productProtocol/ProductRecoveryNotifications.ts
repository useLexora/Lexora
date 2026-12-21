import type { ProductRecoveryItem } from '../../../shared/runtime/productRecovery'
import type { DesktopNotificationInbox } from '../notifications/DesktopNotificationInbox'
import { buddyUserContentToText } from '../../../shared/conversation/buddyUserContent'
import { isUnsavedDraftRecovery } from '../../../shared/runtime/productRecovery'
import { recoveryNotificationPrefix } from '../../shared/desktopNotifications'

const initialRecheckMs = 1_000
const maxRecheckMs = 30_000

export class ProductRecoveryNotifications {
  readonly #inbox: DesktopNotificationInbox
  readonly #items: () => Promise<ProductRecoveryItem[]>
  readonly #onError: (error: unknown) => void
  readonly #published = new Map<string, ProductRecoveryItem['state']>()
  #version = 0
  #refreshing: Promise<void> | undefined
  #recheck: ReturnType<typeof setTimeout> | undefined
  #delay = initialRecheckMs
  #active = true
  #disposed = false

  constructor(inbox: DesktopNotificationInbox, items: () => Promise<ProductRecoveryItem[]>, onError: (error: unknown) => void) {
    this.#inbox = inbox
    this.#items = items
    this.#onError = onError
  }

  #publish(item: ProductRecoveryItem) {
    const { id, state, sourceKind, sourceTitle } = item
    const unsaved = isUnsavedDraftRecovery(item)
    const preview = unsaved && item.content ? [...buddyUserContentToText(item.content).replace(/\s+/gu, ' ').trim()].slice(0, 100).join('') : undefined
    this.#published.set(id, state)
    this.#inbox.publish({
      id: recoveryNotificationPrefix + id,
      kind: 'operation.recovery',
      revision: state,
      occurredAt: item.createdAt,
      origin: 'desktop',
      lifecycle: 'active',
      action: { type: 'review-operation', recoveryId: id },
      presentation: { title: unsaved ? 'desktop.recovery.unsavedInput' : 'desktop.recovery.title', sourceKind, sourceTitle, preview, description: `desktop.recovery.${state}`, icon: 'messageRetry' },
    })
  }

  #scheduleRecheck() {
    if (!this.#active || this.#disposed || this.#recheck)
      return
    this.#recheck = setTimeout(() => {
      this.#recheck = undefined
      void this.reconcile()
    }, this.#delay)
    this.#recheck.unref()
    this.#delay = Math.min(maxRecheckMs, this.#delay * 2)
  }

  #stopRecheck() {
    clearTimeout(this.#recheck)
    this.#recheck = undefined
    this.#delay = initialRecheckMs
  }

  replace(items: ProductRecoveryItem[]) {
    if (!this.#active || this.#disposed)
      return
    this.#version++
    const active = new Set(items.map(item => item.id))
    for (const id of this.#published.keys()) {
      if (!active.has(id) && this.#published.delete(id))
        this.#inbox.withdraw(recoveryNotificationPrefix + id)
    }
    for (const item of items)
      this.#publish(item)
    if (items.some(item => item.state === 'unknown'))
      this.#scheduleRecheck()
    else
      this.#stopRecheck()
  }

  withdraw(id: string) {
    this.#version++
    if (this.#published.delete(id)) {
      this.#inbox.withdraw(recoveryNotificationPrefix + id)
      if (![...this.#published.values()].includes('unknown'))
        this.#stopRecheck()
    }
  }

  reset() {
    this.#active = false
    this.#version++
    this.#stopRecheck()
    for (const id of this.#published.keys())
      this.#inbox.withdraw(recoveryNotificationPrefix + id)
    this.#published.clear()
  }

  resume(): Promise<void> {
    this.#active = true
    return this.reconcile()
  }

  reconcile(): Promise<void> {
    if (!this.#active || this.#disposed)
      return Promise.resolve()
    this.#version++
    return this.#refreshing ??= this.#restore()
  }

  async #restore() {
    try {
      while (this.#active && !this.#disposed) {
        const version = this.#version
        const items = await this.#items().catch((error: unknown) => {
          if (this.#disposed || version !== this.#version)
            return []
          throw error
        })
        if (this.#disposed)
          return
        if (version !== this.#version)
          continue
        this.replace(items)
        const publishedVersion = this.#version
        await this.#inbox.reconcileReadState(recoveryNotificationPrefix)
        if (publishedVersion === this.#version)
          return
      }
    }
    catch (error) {
      this.#scheduleRecheck()
      this.#onError(error)
    }
    finally {
      this.#refreshing = undefined
    }
  }

  dispose() {
    this.#disposed = true
    this.#stopRecheck()
    this.#published.clear()
  }
}
