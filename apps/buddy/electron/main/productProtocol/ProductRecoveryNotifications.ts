import type { ProductRecoveryItem } from '../../../shared/runtime/productRecovery'
import type { DesktopNotificationInbox } from '../notifications/DesktopNotificationInbox'
import type { ProductRecoveryReview } from './ProductRecoveryReview'
import { isDeepStrictEqual } from 'node:util'
import { buddyUserContentToText } from '../../../shared/conversation/buddyUserContent'
import { describeProductRecovery, isDraftSubmissionMethod, isUnsavedDraftRecovery } from '../../../shared/runtime/productRecovery'
import { recoveryNotificationPrefix } from '../../shared/desktopNotifications'

const initialRecheckMs = 1_000
const maxRecheckMs = 30_000
type RecoveryUpdate = Pick<ProductRecoveryReview, 'item' | 'retry'>

export class ProductRecoveryNotifications {
  readonly #inbox: DesktopNotificationInbox
  readonly #items: () => Promise<RecoveryUpdate[]>
  readonly #onError: (error: unknown) => void
  readonly #published = new Set<string>()
  #handoff = new Map<string, string>()
  #pending = new Set<string>()
  readonly #watchedDrafts = new Map<string, string>()
  #version = 0
  #refreshing: Promise<void> | undefined
  #requested = false
  #recheck: ReturnType<typeof setTimeout> | undefined
  #delay = initialRecheckMs
  #active = true
  #disposed = false

  constructor(inbox: DesktopNotificationInbox, items: () => Promise<RecoveryUpdate[]>, onError: (error: unknown) => void) {
    this.#inbox = inbox
    this.#items = items
    this.#onError = onError
  }

  #publish(item: ProductRecoveryItem) {
    const { id, state, sourceKind, sourceTitle } = item
    const unsaved = isUnsavedDraftRecovery(item)
    const preview = item.content ? [...buddyUserContentToText(item.content).replace(/\s+/gu, ' ').trim()].slice(0, 100).join('') : undefined
    this.#published.add(id)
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
    if (!this.#active || this.#disposed || this.#recheck || this.#delay > maxRecheckMs)
      return
    this.#recheck = setTimeout(() => {
      this.#recheck = undefined
      void this.reconcile()
    }, this.#delay)
    this.#recheck.unref()
    this.#delay *= 2
  }

  #stopRecheck() {
    clearTimeout(this.#recheck)
    this.#recheck = undefined
    this.#delay = initialRecheckMs
  }

  needsDraftCheck(method: string, draftId: unknown) {
    if (typeof draftId !== 'string' || (method !== 'composerDrafts.save' && !isDraftSubmissionMethod(method)))
      return false
    for (const watched of this.#watchedDrafts.values()) {
      if (watched === draftId)
        return true
    }
    return false
  }

  replace(reviews: RecoveryUpdate[]) {
    if (!this.#active || this.#disposed)
      return
    this.#version++
    const pending = new Set<string>()
    const handoff = new Map<string, string>()
    this.#watchedDrafts.clear()
    for (const { item, retry } of reviews) {
      if (item.draftId && (item.state === 'unknown' || (item.canRestore && (item.method === 'composerDrafts.save' || item.method === 'composerDrafts.open'))))
        this.#watchedDrafts.set(item.id, item.draftId)
      if (item.state === 'unknown' || retry)
        pending.add(item.id)
      if (isDraftSubmissionMethod(item.method) && (item.state === 'unknown' || item.state === 'accepted'))
        handoff.set(item.id, item.draftReceipt ? 'committed' : item.state)
    }
    if (!pending.size || [...pending].some(id => !this.#pending.has(id)))
      this.#stopRecheck()
    this.#pending = pending
    if (pending.size)
      this.#scheduleRecheck()
    if (!isDeepStrictEqual(handoff, this.#handoff)) {
      this.#handoff = handoff
      this.#inbox.recoveryChanged()
    }
    const active = new Set<string>()
    for (const { item, retry } of reviews) {
      if ((item.state !== 'rejected' && item.state !== 'not_accepted') || !describeProductRecovery(item) || (retry && this.#recheck))
        continue
      active.add(item.id)
      this.#publish(item)
    }
    for (const id of this.#published) {
      if (!active.has(id) && this.#published.delete(id))
        this.#inbox.withdraw(recoveryNotificationPrefix + id)
    }
  }

  withdraw(id: string) {
    if (!this.#active || this.#disposed || (!this.#published.has(id) && !this.#pending.has(id) && !this.#handoff.has(id) && !this.#watchedDrafts.has(id)))
      return
    this.#version++
    this.#watchedDrafts.delete(id)
    if (this.#pending.delete(id) && !this.#pending.size)
      this.#stopRecheck()
    if (this.#handoff.delete(id))
      this.#inbox.recoveryChanged()
    if (this.#published.delete(id))
      this.#inbox.withdraw(recoveryNotificationPrefix + id)
  }

  reset() {
    this.#active = false
    this.#version++
    this.#stopRecheck()
    for (const id of this.#published)
      this.#inbox.withdraw(recoveryNotificationPrefix + id)
    this.#published.clear()
    this.#handoff.clear()
    this.#pending.clear()
    this.#watchedDrafts.clear()
  }

  resume(): Promise<void> {
    this.#active = true
    return this.reconcile()
  }

  reconcile(): Promise<void> {
    if (!this.#active || this.#disposed)
      return Promise.resolve()
    this.#version++
    this.#requested = true
    return this.#refreshing ??= this.#restore()
  }

  async #restore() {
    try {
      while (this.#active && !this.#disposed) {
        this.#requested = false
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
        await this.#inbox.reconcileReadState(recoveryNotificationPrefix)
        // An explicit list already supplied a newer snapshot. Only another
        // reconciliation request requires a fresh pass through the outbox.
        if (!this.#requested)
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
    this.#handoff.clear()
    this.#pending.clear()
    this.#watchedDrafts.clear()
  }
}
