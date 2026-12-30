import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { afterTransactionCommit, withTransaction } from './transaction'

export type NotificationOrigin = 'account' | 'local-runtime' | 'platform-public'

export interface NotificationAttentionRecord {
  notificationId: string
  origin: NotificationOrigin
  kind: string
  revision: string
  seenRevision: string | null
  payload: unknown
  occurredAt: string
  firstObservedAt: string
  lastObservedAt: string
  resolvedAt: string | null
}

export interface ObserveNotificationInput {
  notificationId: string
  origin: NotificationOrigin
  kind: string
  revision: string
  payload: unknown
  occurredAt: string
  observedAt: string
  resolvedAt: string | null
}

export interface NotificationChange {
  readonly id: string
  readonly kind: 'added' | 'changed' | 'removed'
}

export interface NotificationAttentionRepository {
  commit: (work: () => NotificationChange[], publish: (changes: NotificationChange[], unseenCount: number) => void, previousUnseen?: number) => boolean
  countUnseenApplicationNotifications: () => number
  findById: (notificationId: string) => NotificationAttentionRecord | null
  list: () => NotificationAttentionRecord[]
  markAllSeen: (seenAt: string) => NotificationChange[]
  markResolved: (notificationId: string, resolvedAt: string) => boolean
  markSeen: (notificationId: string, revision: string, seenAt: string) => boolean
  observe: (input: ObserveNotificationInput, current?: NotificationAttentionRecord | null) => NotificationChange | null
  observeMany: (inputs: ObserveNotificationInput[]) => NotificationChange[]
  hasExpired: (before: string) => boolean
  pruneResolvedLocalBefore: (before: string) => NotificationChange[]
  remove: (notificationId: string) => boolean
}

interface NotificationAttentionRow {
  notification_id: string
  origin: NotificationOrigin
  kind: string
  revision: string
  seen_revision: string | null
  payload_json: string
  occurred_at: string
  first_observed_at: string
  last_observed_at: string
  resolved_at: string | null
}

const applicationKinds = `kind IN ('model.source-parameters-updated', 'automation.run.completed', 'automation.run.failed')`
const expired = `origin = 'local-runtime' AND resolved_at < ? AND ${applicationKinds}`

export function createNotificationAttentionRepository(
  database: DatabaseSync,
): NotificationAttentionRepository {
  const find = database.prepare('SELECT * FROM notification_attention_states WHERE notification_id = ?')
  const findMany = database.prepare(`SELECT * FROM notification_attention_states
    WHERE notification_id IN (SELECT value FROM json_each(?))`)
  const list = database.prepare(`SELECT * FROM notification_attention_states WHERE ${applicationKinds}`)
  const countUnseen = database.prepare(`SELECT COUNT(*) AS count FROM notification_attention_states
    WHERE ${applicationKinds} AND seen_revision IS NOT revision`)
  const upsert = database.prepare(`
    INSERT INTO notification_attention_states (
      notification_id, origin, kind, revision, seen_revision, payload_json,
      occurred_at, first_observed_at, last_observed_at, resolved_at
    ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)
    ON CONFLICT (notification_id) DO UPDATE SET
      origin = excluded.origin,
      kind = excluded.kind,
      revision = excluded.revision,
      payload_json = excluded.payload_json,
      occurred_at = excluded.occurred_at,
      last_observed_at = excluded.last_observed_at,
      resolved_at = excluded.resolved_at
  `)
  const markSeen = database.prepare(`
    UPDATE notification_attention_states
    SET seen_revision = revision, last_observed_at = ?
    WHERE notification_id = ? AND revision = ? AND seen_revision IS NOT revision AND ${applicationKinds}
  `)
  const markAllSeen = database.prepare(`
    UPDATE notification_attention_states
    SET seen_revision = revision, last_observed_at = ?
    WHERE seen_revision IS NOT revision AND ${applicationKinds}
    RETURNING notification_id AS id, 'changed' AS kind
  `)
  const markResolved = database.prepare(`
    UPDATE notification_attention_states
    SET resolved_at = ?, last_observed_at = ?
    WHERE notification_id = ? AND resolved_at IS NULL
  `)
  const hasExpired = database.prepare(`SELECT 1 FROM notification_attention_states WHERE ${expired} LIMIT 1`)
  const pruneResolvedLocalBefore = database.prepare(`DELETE FROM notification_attention_states
    WHERE ${expired} RETURNING notification_id AS id, 'removed' AS kind`)
  const remove = database.prepare('DELETE FROM notification_attention_states WHERE notification_id = ?')

  function findById(notificationId: string): NotificationAttentionRecord | null {
    const row = find.get(notificationId) as NotificationAttentionRow | undefined
    return row ? toRecord(row) : null
  }

  function observe(input: ObserveNotificationInput, current = findById(input.notificationId)): NotificationChange | null {
    if (current && current.origin === input.origin && current.kind === input.kind
      && current.revision === input.revision && current.occurredAt === input.occurredAt
      && current.resolvedAt === input.resolvedAt && isDeepStrictEqual(current.payload, input.payload)) {
      return null
    }
    upsert.run(
      input.notificationId,
      input.origin,
      input.kind,
      input.revision,
      JSON.stringify(input.payload),
      input.occurredAt,
      input.observedAt,
      input.observedAt,
      input.resolvedAt,
    )
    return { id: input.notificationId, kind: current ? 'changed' : 'added' }
  }

  function countUnseenApplicationNotifications(): number {
    return Number(countUnseen.get()!.count)
  }

  return {
    commit(work, publish, previousUnseen) {
      const nested = database.isTransaction
      return withTransaction(database, () => {
        const changes = work()
        if (!changes.length)
          return false
        // New observations start unseen. Avoid recounting the whole inbox on every
        // backfill page; an outer transaction can have unpublished receipt writes.
        const unseenCount = !nested && previousUnseen !== undefined && changes.every(change => change.kind === 'added')
          ? previousUnseen + changes.length
          : countUnseenApplicationNotifications()
        afterTransactionCommit(database, () => publish(changes, unseenCount), () => console.error('NOTIFICATION_OBSERVER_FAILED'))
        return true
      })
    },
    countUnseenApplicationNotifications,
    findById,
    list() {
      return (list.all() as unknown as NotificationAttentionRow[]).map(toRecord)
    },
    markAllSeen(seenAt) {
      return markAllSeen.all(seenAt) as unknown as NotificationChange[]
    },
    markResolved(notificationId, resolvedAt) {
      return Number(markResolved.run(resolvedAt, resolvedAt, notificationId).changes) === 1
    },
    markSeen(notificationId, revision, seenAt) {
      return Number(markSeen.run(seenAt, notificationId, revision).changes) === 1
    },
    observe,
    observeMany(inputs) {
      if (inputs.length === 1) {
        const change = observe(inputs[0]!)
        return change ? [change] : []
      }
      const rows = findMany.all(JSON.stringify(inputs.map(input => input.notificationId))) as unknown as NotificationAttentionRow[]
      const current = new Map(rows.map(row => [row.notification_id, toRecord(row)]))
      return inputs.flatMap(input => observe(input, current.get(input.notificationId) ?? null) ?? [])
    },
    hasExpired: before => !!hasExpired.get(before),
    pruneResolvedLocalBefore: before => pruneResolvedLocalBefore.all(before) as unknown as NotificationChange[],
    remove(notificationId) {
      return Number(remove.run(notificationId).changes) === 1
    },
  }
}

function toRecord(row: NotificationAttentionRow): NotificationAttentionRecord {
  return {
    notificationId: row.notification_id,
    origin: row.origin,
    kind: row.kind,
    revision: row.revision,
    seenRevision: row.seen_revision,
    payload: JSON.parse(row.payload_json),
    occurredAt: row.occurred_at,
    firstObservedAt: row.first_observed_at,
    lastObservedAt: row.last_observed_at,
    resolvedAt: row.resolved_at,
  }
}
