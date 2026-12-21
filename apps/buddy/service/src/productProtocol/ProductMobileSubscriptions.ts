import type { ProductAttentionItem } from '../../../shared/productProtocol/attention'
import type { ProductWorkbenchOverview } from '../../../shared/productProtocol/workbench'
import type { ProductQueries } from './ProductQueries'
import type { ProductSyncPublisher } from './ProductSyncPublisher'

import { attentionExpiry } from './ProductAttention'

interface Overview {
  scope: string | null | undefined
  value: ProductWorkbenchOverview
}

export class ProductMobileSubscriptions {
  readonly #overviews = new Map<string, Overview>()
  readonly #attention = new Map<string, Map<string, ProductAttentionItem | null>>()
  readonly #dirty = new Set<string>()
  readonly #deadlines = new Map<string, number>()
  #timer?: ReturnType<typeof setTimeout>
  #next = Infinity
  #queued = false
  #overviewDirty = false

  readonly #queries: ProductQueries
  readonly #publisher: ProductSyncPublisher

  constructor(queries: ProductQueries, publisher: ProductSyncPublisher) {
    this.#queries = queries
    this.#publisher = publisher
  }

  startAttention(reader: ProductQueries, now: number) {
    this.#attention.clear()
    this.#deadlines.clear()
    for (const { id, conversationId, expiresAtMs, value } of reader.attention.keys(now)) {
      let items = this.#attention.get(conversationId)
      if (!items)
        this.#attention.set(conversationId, items = new Map())
      items.set(id, value)
      if (expiresAtMs !== null)
        this.#rememberDeadline(conversationId, expiresAtMs)
    }
    this.#schedule()
  }

  seedResults(items: ProductAttentionItem[]) {
    for (const item of items) {
      const baseline = this.#attention.get(item.conversationId)
      if (baseline?.get(item.id) === null)
        baseline.set(item.id, item)
    }
  }

  #rememberDeadline(id: string, time: number) {
    this.#deadlines.set(id, Math.min(time, this.#deadlines.get(id) ?? Infinity))
  }

  #schedule() {
    let next = Infinity
    for (const time of this.#deadlines.values()) next = Math.min(next, time)
    if (this.#next === next)
      return
    clearTimeout(this.#timer)
    this.#next = next
    if (Number.isFinite(next)) {
      this.#timer = setTimeout(() => {
        this.#next = Infinity
        this.flush()
      }, Math.min(2_147_483_647, Math.max(1, next - Date.now())))
      this.#timer.unref()
    }
  }

  startOverview(name: string, scope: ProductWorkbenchOverview['spaceId'], value: ProductWorkbenchOverview) {
    this.#overviews.set(name, { scope, value })
  }

  forgetOverview(name: string) {
    this.#overviews.delete(name)
  }

  changed(conversationId: string | null, counts = true) {
    if (counts && this.#overviews.size)
      this.#overviewDirty = true
    if (conversationId !== null && this.#publisher.subscriptionCount('taskAttention'))
      this.#dirty.add(conversationId)
    if (!this.#overviewDirty && !this.#dirty.size)
      return
    if (this.#queued)
      return
    this.#queued = true
    queueMicrotask(() => {
      if (this.#queued)
        this.flush()
    })
  }

  flush() {
    this.#queued = false
    const now = Date.now()
    for (const [id, time] of this.#deadlines) {
      if (time <= now)
        this.#dirty.add(id)
    }
    const changed = [...this.#dirty]
    this.#dirty.clear()
    if (this.#overviewDirty) {
      this.#overviewDirty = false
      this.refreshOverviews()
    }
    if (!this.#publisher.subscriptionCount('taskAttention')) {
      this.#attention.clear()
      this.#deadlines.clear()
      this.#schedule()
      return
    }
    for (const conversationId of changed) {
      this.#deadlines.delete(conversationId)
      this.#publisher.publishCommitted('taskAttention', () => {
        const previous = this.#attention.get(conversationId)
        const current = new Map(this.#queries.attention.forTask(conversationId, now).map(item => [item.id, item]))
        for (const item of current.values()) {
          const expires = attentionExpiry(item)
          if (expires !== null)
            this.#rememberDeadline(conversationId, expires)
        }
        const removed = [...previous?.keys() ?? []].filter(id => !current.has(id)).map(id => ({ kind: 'remove' as const, id }))
        const added = [...current.values()].filter(item => JSON.stringify(previous?.get(item.id)) !== JSON.stringify(item)).map(value => ({ kind: 'upsert' as const, value }))
        if (current.size)
          this.#attention.set(conversationId, current)
        else this.#attention.delete(conversationId)
        return [...removed, ...added]
      })
    }
    this.#schedule()
  }

  refreshOverviews(spaceId?: string) {
    for (const [name, entry] of this.#overviews) {
      if (!this.#publisher.subscriptionCount(name)) {
        this.#overviews.delete(name)
        continue
      }
      if (spaceId !== undefined && spaceId !== entry.scope)
        continue
      this.#publisher.publishCommitted(name, () => {
        const value = this.#queries.workbench.overview(entry.scope)
        if (JSON.stringify(value) === JSON.stringify(entry.value))
          return []
        entry.value = value
        return [value]
      })
    }
  }

  dispose() {
    clearTimeout(this.#timer)
    this.#deadlines.clear()
    this.#queued = false
    this.#overviewDirty = false
    this.#dirty.clear()
    this.#attention.clear()
    this.#overviews.clear()
  }
}
