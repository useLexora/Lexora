import type { AutomationRunCursor, AutomationRunNotifications, AutomationRunNotificationSource, RunNotificationChange } from '../storage/automationRunNotification'
import type {
  NotificationAttentionRecord,
  NotificationAttentionRepository,
  NotificationChange,
} from '../storage/notificationAttentionRepository'
import type { ProviderModelStateRecord } from '../storage/providerModelStateRepository'
import { randomUUID } from 'node:crypto'
import { Emitter } from '../../../shared/events/Emitter'
import { copyEventSnapshot } from '../../../shared/events/eventSnapshot'
import { automationRunObservation, notificationRetentionCutoff } from '../storage/automationRunNotification'

const MODEL_UPDATE_NOTIFICATION_ID = 'local:model-source-parameters-updated'

interface ModelUpdateAttentionNotification {
  action: { type: 'open-model-settings' }
  attention: 'seen' | 'unseen'
  audience: 'device'
  id: string
  kind: 'model.source-parameters-updated'
  lifecycle: 'active' | 'resolved'
  occurredAt: string
  origin: 'local-runtime'
  payload: { modelCount: number }
  resolvedAt: string | null
  revision: string
}

interface AutomationRunAttentionNotification {
  action: {
    conversationId: string
    runId: string
    type: 'open-conversation'
  }
  attention: 'seen' | 'unseen'
  audience: 'device'
  id: string
  kind: 'automation.run.completed' | 'automation.run.failed'
  lifecycle: 'resolved'
  occurredAt: string
  origin: 'local-runtime'
  payload: {
    automationId: string
    automationName: string
    errorCode: string | null
  }
  resolvedAt: string
  revision: string
}

export type AttentionNotification
  = | AutomationRunAttentionNotification
    | ModelUpdateAttentionNotification

export interface AttentionNotificationList {
  items: AttentionNotification[]
  unseenCount: number
}

export interface AttentionNotificationServiceOptions {
  attention: NotificationAttentionRepository
  automationRuns: AutomationRunNotifications
  listModels: () => ProviderModelStateRecord[]
  now?: () => string
}

export interface NotificationCommit {
  readonly revision: number
  readonly operationId: string
  readonly reason: 'reconcile' | 'seen' | 'removed'
  readonly changes: readonly NotificationChange[]
  readonly unseenCount: number
}

export class AttentionNotificationService {
  readonly #commits = new Emitter<NotificationCommit>(() => console.error('NOTIFICATION_OBSERVER_FAILED'))
  readonly onDidCommit = this.#commits.event
  #revision = 0
  #publishedUnseen: number | undefined
  #disposed = false
  readonly #attention: NotificationAttentionRepository
  readonly #automationRuns: AutomationRunNotifications
  readonly #listModels: () => ProviderModelStateRecord[]
  readonly #now: () => string

  constructor(options: AttentionNotificationServiceOptions) {
    this.#attention = options.attention
    this.#automationRuns = options.automationRuns
    this.#listModels = options.listModels
    this.#now = options.now ?? (() => new Date().toISOString())
  }

  list(): AttentionNotificationList {
    this.#pruneExpired(this.#now())
    return this.#read()
  }

  get snapshot() { return copyEventSnapshot({ revision: this.#revision, ...this.#read() }) }

  markAllSeen(): AttentionNotificationList {
    const now = this.#now()
    this.#pruneExpired(now)
    this.#commit('seen', () => this.#attention.markAllSeen(now))
    return this.#read()
  }

  markSeen(notificationId: string, revision: string): AttentionNotificationList {
    const now = this.#now()
    this.#pruneExpired(now)
    this.#commit('seen', () => this.#attention.markSeen(notificationId, revision, now) ? [{ id: notificationId, kind: 'changed' }] : [])
    return this.#read()
  }

  // The exact receipt is already durable: publish its change without projecting other sources.
  publishRunSeen({ id, kind, unseenCount }: RunNotificationChange): void {
    this.#publish('seen', [{ id, kind }], unseenCount)
  }

  removeAutomationRun(runId: string): boolean {
    const id = `local:automation-run:${runId}`
    return this.#commit('removed', () => this.#attention.remove(id) ? [{ id, kind: 'removed' }] : [])
  }

  dispose(): void {
    this.#disposed = true
    this.#commits.dispose()
  }

  reconcileAutomationHistory(cursor: AutomationRunCursor | null): AutomationRunCursor | null {
    this.#assertOpen()
    const now = this.#now()
    const cutoff = new Date(notificationRetentionCutoff(now)).toISOString()
    if (!cursor) {
      this.#publishedUnseen = undefined
      this.#pruneExpired(now)
    }
    const page = this.#automationRuns.page(cutoff, cursor)
    this.#observeRuns(page.runs, now, this.#publishedUnseen)
    return page.next
  }

  reconcileAutomationRuns(runIds: readonly string[]): void {
    this.#assertOpen()
    this.#observeRuns(this.#automationRuns.find(runIds), this.#now())
  }

  reconcileModels(): void {
    this.#assertOpen()
    const now = this.#now()
    const pending = this.#listModels().filter(model => (
      model.overrideContextWindow !== null
      && model.overrideMaxTokens !== null
      && model.acknowledgedSourceRevision !== model.sourceRevision
    ))
    const current = this.#attention.findById(MODEL_UPDATE_NOTIFICATION_ID)
    if (pending.length === 0) {
      if (current?.resolvedAt === null) {
        this.#commit('reconcile', () => this.#attention.markResolved(MODEL_UPDATE_NOTIFICATION_ID, now)
          ? [{ id: MODEL_UPDATE_NOTIFICATION_ID, kind: 'changed' }]
          : [])
      }
      return
    }
    const latest = pending.reduce((value, model) => (
      model.sourceRevision > value.sourceRevision ? model : value
    ))
    const revision = current && current.revision > latest.sourceRevision
      ? current.revision
      : latest.sourceRevision
    this.#commit('reconcile', () => {
      const change = this.#attention.observe({
        kind: 'model.source-parameters-updated',
        notificationId: MODEL_UPDATE_NOTIFICATION_ID,
        observedAt: now,
        occurredAt: Number.isNaN(Date.parse(latest.sourceRevision))
          ? latest.updatedAt
          : latest.sourceRevision,
        origin: 'local-runtime',
        payload: { modelCount: pending.length },
        resolvedAt: null,
        revision,
      }, current)
      return change ? [change] : []
    })
  }

  #observeRuns(runs: AutomationRunNotificationSource[], now: string, previousUnseen?: number): void {
    const observations = runs.flatMap(run => automationRunObservation(run, now) ?? [])
    if (observations.length)
      this.#commit('reconcile', () => this.#attention.observeMany(observations), previousUnseen)
  }

  #pruneExpired(now: string): void {
    this.#assertOpen()
    const cutoff = new Date(notificationRetentionCutoff(now)).toISOString()
    if (this.#attention.hasExpired(cutoff))
      this.#commit('reconcile', () => this.#attention.pruneResolvedLocalBefore(cutoff))
  }

  #read(): AttentionNotificationList {
    const items = this.#attention.list().map(toNotification).sort(compareNotifications)
    return { items, unseenCount: items.filter(item => item.attention === 'unseen').length }
  }

  #assertOpen(): void {
    if (this.#disposed)
      throw new Error('NOTIFICATIONS_DISPOSED')
  }

  #commit(reason: NotificationCommit['reason'], work: () => NotificationChange[], previousUnseen?: number): boolean {
    this.#assertOpen()
    return this.#attention.commit(work, (changes, unseenCount) => this.#publish(reason, changes, unseenCount), previousUnseen)
  }

  #publish(reason: NotificationCommit['reason'], changes: NotificationChange[], unseenCount: number): void {
    if (this.#disposed)
      return
    this.#publishedUnseen = unseenCount
    this.#commits.fire(copyEventSnapshot({ revision: ++this.#revision, operationId: randomUUID(), reason, changes, unseenCount }))
  }
}

function compareNotifications(left: AttentionNotification, right: AttentionNotification): number {
  if (left.attention !== right.attention)
    return left.attention === 'unseen' ? -1 : 1
  if (left.lifecycle !== right.lifecycle)
    return left.lifecycle === 'active' ? -1 : 1
  return right.occurredAt.localeCompare(left.occurredAt) || right.id.localeCompare(left.id)
}

function toNotification(record: NotificationAttentionRecord): AttentionNotification {
  if (record.kind === 'automation.run.completed' || record.kind === 'automation.run.failed') {
    const payload = record.payload as AutomationRunAttentionNotification['payload'] & {
      conversationId: string
      runId: string
    }
    return {
      action: {
        conversationId: payload.conversationId,
        runId: payload.runId,
        type: 'open-conversation',
      },
      attention: record.seenRevision === record.revision ? 'seen' as const : 'unseen' as const,
      audience: 'device' as const,
      id: record.notificationId,
      kind: record.kind,
      lifecycle: 'resolved' as const,
      occurredAt: record.occurredAt,
      origin: 'local-runtime' as const,
      payload: {
        automationId: payload.automationId,
        automationName: payload.automationName,
        errorCode: payload.errorCode,
      },
      resolvedAt: record.resolvedAt!,
      revision: record.revision,
    }
  }
  return {
    action: { type: 'open-model-settings' },
    attention: record.seenRevision === record.revision ? 'seen' as const : 'unseen' as const,
    audience: 'device' as const,
    id: record.notificationId,
    kind: 'model.source-parameters-updated',
    lifecycle: record.resolvedAt === null ? 'active' as const : 'resolved' as const,
    occurredAt: record.occurredAt,
    origin: 'local-runtime' as const,
    payload: record.payload as { modelCount: number },
    resolvedAt: record.resolvedAt,
    revision: record.revision,
  }
}
