import type { DatabaseSync } from 'node:sqlite'
import type { z } from 'zod'
import type { productWorkbenchListInputSchema } from '../../../shared/productProtocol/queries'
import type { ProductWorkbenchFilter, ProductWorkbenchOverview } from '../../../shared/productProtocol/workbench'
import type { ProductTaskReadModel } from './ProductTaskReadModel'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { ProductProtocolError } from '../../../shared/productProtocol/errors'
import { encodeProductFrame, PRODUCT_LIMITS, productByteLength } from '../../../shared/productProtocol/limits'
import { productIdSchema } from '../../../shared/productProtocol/scalars'
import { productWorkbenchOverviewSchema } from '../../../shared/productProtocol/workbench'
import { timestampSchema } from '../../../shared/runtime/apiValidation'
import { HISTORY_CANDIDATE_ACTIVITY_SQL } from '../storage/conversationActivity'

import { taskHistoryReady } from '../storage/taskHistoryOrder'

const filters = {
  all: '1',
  approvals: `EXISTS (SELECT 1 FROM runs r JOIN approvals a ON a.run_id = r.id
    WHERE r.conversation_id = c.id AND a.status = 'pending')`,
  questions: `EXISTS (SELECT 1 FROM runs r JOIN user_questions q ON q.run_id = r.id
    WHERE r.conversation_id = c.id AND json_extract(q.request_json, '$.status') = 'pending')`,
  unread: `(attention.forced_unread = 1 OR EXISTS (SELECT 1 FROM (
    SELECT r.id FROM runs r WHERE r.conversation_id = c.id AND r.execution_kind = 'root'
      AND r.status IN ('completed', 'failed') AND r.purpose <> 'conversation.compaction'
    ORDER BY r.completed_at DESC, r.rowid DESC LIMIT 1
  ) result WHERE result.id IS NOT attention.seen_run_id))`,
  marked: 'attention.mark_id IS NOT NULL',
} satisfies Record<ProductWorkbenchFilter, string>

function visibleTasks(spaceId?: string | null, indexed = false) {
  const space = indexed ? 'h.space_id' : 'c.space_id'
  const scope = spaceId === null ? `AND ${space} IS NULL` : typeof spaceId === 'string' ? `AND ${space} = (SELECT id FROM spaces WHERE id = ? AND revoked_at IS NULL)` : ''
  return `FROM ${indexed ? 'task_history_order h CROSS JOIN conversations c ON c.id = h.conversation_id' : 'conversations c'} LEFT JOIN task_attention attention ON attention.conversation_id = c.id
    WHERE c.archived_at IS NULL AND c.deleted_at IS NULL ${scope}`
}

type ListInput = z.infer<typeof productWorkbenchListInputSchema>
interface PageKey { id: string, activityAt: string, createdAt: string }

function encodeCursor(scope: string, key: PageKey) {
  return `wb2.${Buffer.from(JSON.stringify([scope, key.activityAt, key.createdAt, key.id])).toString('base64url')}`
}

function decodeCursor(encoded: string, scope: string): PageKey {
  try {
    const value: unknown = JSON.parse(Buffer.from(encoded.slice(4), 'base64url').toString('utf8'))
    if (!Array.isArray(value) || value.length !== 4 || value[0] !== scope)
      throw new ProductProtocolError('CURSOR_EXPIRED')
    const key = { activityAt: timestampSchema.parse(value[1]), createdAt: timestampSchema.parse(value[2]), id: productIdSchema.parse(value[3]) }
    if (encodeCursor(scope, key) !== encoded)
      throw new ProductProtocolError('CURSOR_EXPIRED')
    return key
  }
  catch { throw new ProductProtocolError('CURSOR_EXPIRED') }
}

export class ProductWorkbench {
  readonly #database: DatabaseSync
  readonly #instance: string
  readonly #tasks: Pick<ProductTaskReadModel, 'summaries'>

  constructor(database: DatabaseSync, instance: string, tasks: Pick<ProductTaskReadModel, 'summaries'>) {
    this.#database = database
    this.#instance = instance
    this.#tasks = tasks
  }

  overview(spaceId?: string | null): ProductWorkbenchOverview {
    const counts = this.#database.prepare(`SELECT COUNT(*) AS "all",
      COUNT(*) FILTER (WHERE ${filters.approvals}) AS approvals,
      COUNT(*) FILTER (WHERE ${filters.questions}) AS questions,
      COUNT(*) FILTER (WHERE ${filters.unread}) AS unread,
      COUNT(*) FILTER (WHERE ${filters.marked}) AS marked
      ${visibleTasks(spaceId)}`).get(...(typeof spaceId === 'string' ? [spaceId] : []))
    return productWorkbenchOverviewSchema.parse({ ...counts, ...(spaceId !== undefined ? { spaceId } : {}) })
  }

  listTasks(input: ListInput) {
    const { spaceId, filter, limit } = input
    const params = typeof spaceId === 'string' ? [spaceId] : []
    const scope = createHash('sha256').update(JSON.stringify({ instance: this.#instance, spaceId, filter })).digest('hex')
    const cursor = input.cursor !== null ? decodeCursor(input.cursor, scope) : null
    if (cursor && typeof spaceId === 'string' && !this.#database.prepare('SELECT 1 FROM spaces WHERE id = ? AND revoked_at IS NULL').get(spaceId))
      throw new ProductProtocolError('CURSOR_EXPIRED')
    const boundary = cursor ? [cursor.activityAt, cursor.createdAt, cursor.id] : []
    const indexed = taskHistoryReady(this.#database)
    const rows = this.#database.prepare(indexed
      ? `SELECT h.conversation_id AS id, h.created_at AS createdAt, h.activity_at AS activityAt
      ${visibleTasks(spaceId, true)} AND (${filters[filter]})
      ${cursor ? 'AND (h.activity_at, h.created_at, h.conversation_id) < (?, ?, ?)' : ''}
      ORDER BY h.activity_at DESC, h.created_at DESC, h.conversation_id DESC LIMIT ?`
      : `WITH history_candidates AS MATERIALIZED (
      SELECT c.id, c.created_at ${visibleTasks(spaceId)}
      AND (${filters[filter]}) ${cursor ? 'AND (c.created_at, c.created_at, c.id) < (?, ?, ?)' : ''}
    ), task_activity AS MATERIALIZED (${HISTORY_CANDIDATE_ACTIVITY_SQL}), ranked AS (
      SELECT c.id, c.created_at AS createdAt, MAX(c.created_at, COALESCE(a.latest_fact_at, c.created_at)) AS activityAt
      FROM history_candidates c LEFT JOIN task_activity a ON a.conversation_id = c.id
    ) SELECT id, activityAt, createdAt FROM ranked ${cursor ? 'WHERE (activityAt, createdAt, id) < (?, ?, ?)' : ''}
      ORDER BY activityAt DESC, createdAt DESC, id DESC LIMIT ?`)
      .all(...params, ...indexed ? [] : boundary, ...boundary, limit + 1) as unknown as PageKey[]
    const selected = rows.slice(0, limit)
    const summaries = this.#tasks.summaries(selected.map(row => row.id))
    const items = []
    let bytes = 0
    for (const row of selected) {
      const item = summaries.get(row.id)
      if (!item)
        throw new ProductProtocolError('OBJECT_DELETED')
      bytes += productByteLength(JSON.stringify(item)) + 1
      if (bytes > PRODUCT_LIMITS.pageBytes - 4096) {
        if (!items.length)
          throw new ProductProtocolError('PAGE_TOO_LARGE')
        break
      }
      items.push(item)
    }
    const page = { items, nextCursor: items.length < rows.length ? encodeCursor(scope, rows[items.length - 1]!) : null }
    encodeProductFrame(page, PRODUCT_LIMITS.pageBytes)
    return page
  }
}
