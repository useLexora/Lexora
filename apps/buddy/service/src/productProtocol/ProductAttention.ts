import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import type { ProductAttentionItem } from '../../../shared/productProtocol/attention'
import { createHash } from 'node:crypto'
import { productAttentionSchema } from '../../../shared/productProtocol/attention'
import { ProductProtocolError } from '../../../shared/productProtocol/errors'
import { PRODUCT_LIMITS, productByteLength } from '../../../shared/productProtocol/limits'
import { decodeProductCursor, encodeProductCursor, PRODUCT_INTEGER_MAX } from '../../../shared/productProtocol/scalars'
import { searchableText } from './ProductHistorySearch'
import { productQueryRevision } from './ProductQueryRevisions'

type Kind = ProductAttentionItem['kind']
type Row = Record<string, SQLOutputValue>
const kinds = ['approval', 'question', 'result'] as const
const visibleBranch = 'JOIN conversation_branches b ON b.id = r.branch_id AND b.conversation_id = c.id'
const runScope = `JOIN runs r ON r.id = s.run_id JOIN conversations c ON c.id = r.conversation_id ${visibleBranch}`
const expiry = 'json_extract(review.review_json, \'$.expiresAt\')'
const resultWindowSeconds = 10 * 60
const finishedAt = 'unixepoch(r.completed_at, \'subsec\')'
const clock = 'unixepoch(:now, \'subsec\')'
const sources = {
  approval: {
    position: 's.rowid',
    objectId: 's.id',
    fields: `s.created_at AS occurredAt, ${expiry} AS expiresAt`,
    from: `approvals s JOIN approval_reviews review ON review.approval_id = s.id ${runScope}`,
    effective: `s.status = 'pending' AND r.status IN ('queued', 'running') AND unixepoch(${expiry}, 'subsec') > ${clock}`,
  },
  question: {
    position: 's.rowid',
    objectId: 's.id',
    fields: 'json_extract(s.request_json, \'$.createdAt\') AS occurredAt',
    from: `user_questions s ${runScope}`,
    effective: `json_extract(s.request_json, '$.status') = 'pending'
      AND json_extract(s.request_json, '$.id') = s.id AND json_extract(s.request_json, '$.runId') = r.id
      AND json_extract(s.request_json, '$.branchId') = r.branch_id AND json_extract(s.request_json, '$.conversationId') = c.id
      AND (r.status IN ('queued', 'running') OR (r.status = 'completed' AND json_extract(s.request_json, '$.mode') = 'async'))`,
  },
  result: {
    position: 'c.rowid',
    objectId: 'r.id',
    fields: 'r.completed_at AS occurredAt, r.status',
    from: `conversations c LEFT JOIN task_attention attention ON attention.conversation_id = c.id
      JOIN runs r ON r.id = (SELECT latest.id FROM runs latest WHERE latest.conversation_id = c.id
        AND latest.execution_kind = 'root' AND latest.status IN ('completed', 'failed') AND latest.purpose <> 'conversation.compaction'
        ORDER BY latest.completed_at DESC, latest.rowid DESC LIMIT 1) ${visibleBranch}`,
    effective: `${finishedAt} > ${clock} - ${resultWindowSeconds} AND ${finishedAt} <= ${clock}
      AND (attention.forced_unread = 1 OR attention.seen_run_id IS NOT r.id)`,
  },
} as const

function expiryMillis(kind: Kind, timestamp: string): number | null {
  if (kind === 'question')
    return null
  return Date.parse(timestamp) + (kind === 'result' ? resultWindowSeconds * 1000 : 0)
}

export function attentionExpiry(item: ProductAttentionItem): number | null {
  return expiryMillis(item.kind, item.kind === 'approval' ? item.expiresAt : item.occurredAt)
}

export class ProductAttention {
  readonly #database: DatabaseSync
  readonly #instance: string

  constructor(database: DatabaseSync, instance: string) {
    this.#database = database
    this.#instance = instance
  }

  keys(now = Date.now()) {
    const at = new Date(now).toISOString()
    const keys: Array<{ id: string, conversationId: string, expiresAtMs: number | null, value: ProductAttentionItem | null }> = []
    for (const kind of ['approval', 'question'] as const) {
      for (const row of this.#rows(kind, undefined, at, '0', -1)) {
        const value = this.#project(kind, row)
        keys.push({ id: value.id, conversationId: value.conversationId, expiresAtMs: attentionExpiry(value), value })
      }
    }
    const results = this.#database.prepare(`SELECT r.id, c.id AS conversationId, r.completed_at AS occurredAt
      FROM ${sources.result.from} WHERE ${this.#where('result', undefined)}`).iterate({ now: at })
    for (const row of results)
      keys.push({ id: `result:${row.id}`, conversationId: String(row.conversationId), expiresAtMs: expiryMillis('result', String(row.occurredAt)), value: null })
    return keys
  }

  forTask(conversationId: string, now = Date.now()): ProductAttentionItem[] {
    const at = new Date(now).toISOString()
    return kinds.flatMap(kind => this.#rows(kind, conversationId, at, '0', -1).map(row => this.#project(kind, row)))
  }

  page(input: Record<string, unknown>, now = Date.now()): { items: ProductAttentionItem[], nextCursor: string | null } {
    const task = typeof input.conversationId === 'string' ? input.conversationId : undefined
    const at = new Date(now).toISOString()
    const limit = Number(input.limit ?? PRODUCT_LIMITS.pageItems)
    const items: ProductAttentionItem[] = []
    let bytes = 0
    let lastKind: Kind = 'approval'
    let position = '0'
    let stamp: { scope: string, revision: string, branchId: null } | undefined
    const binding = () => stamp ??= this.#binding(task, at)
    if (input.cursor) {
      try {
        const cursor = decodeProductCursor(String(input.cursor), binding())
        const kind = kinds.find(value => value === cursor.anchorId)
        if (!kind || cursor.upperBound !== String(PRODUCT_INTEGER_MAX))
          throw new Error('CURSOR_INVALID')
        lastKind = kind
        position = cursor.position
      }
      catch { throw new ProductProtocolError('CURSOR_EXPIRED') }
    }
    const next = () => encodeProductCursor({ ...binding(), version: 1, upperBound: String(PRODUCT_INTEGER_MAX), position, anchorId: lastKind })
    for (const kind of kinds.slice(kinds.indexOf(lastKind))) {
      for (const row of this.#rows(kind, task, at, kind === lastKind ? position : '0', limit + 1 - items.length)) {
        if (items.length >= limit)
          return { items, nextCursor: next() }
        const item = this.#project(kind, row)
        const size = productByteLength(JSON.stringify(item)) + 1
        if (bytes + size > PRODUCT_LIMITS.pageBytes - 4096) {
          if (!items.length)
            throw new ProductProtocolError('PAGE_TOO_LARGE')
          return { items, nextCursor: next() }
        }
        items.push(item)
        bytes += size
        lastKind = kind
        position = String(row.position)
      }
    }
    return { items, nextCursor: null }
  }

  #where(kind: Kind, task: string | undefined) {
    return `c.deleted_at IS NULL AND c.archived_at IS NULL ${task === undefined ? '' : 'AND c.id = :task'} AND ${sources[kind].effective}`
  }

  #binding(task: string | undefined, at: string) {
    const deadlines = (['approval', 'result'] as const).map((kind) => {
      const deadline = kind === 'approval' ? `unixepoch(${expiry}, 'subsec')` : `${finishedAt} + ${resultWindowSeconds}`
      const latestStart = kind === 'result' ? `, MAX(${finishedAt}) AS latestStart` : ''
      return this.#database.prepare(`SELECT MIN(${deadline}) AS deadline${latestStart} FROM ${sources[kind].from} WHERE ${this.#where(kind, task)}`)
        .get({ now: at, ...(task === undefined ? {} : { task }) })
    })
    const scope = createHash('sha256').update(JSON.stringify(['attention.list', this.#instance, task, deadlines])).digest('hex')
    return { scope, branchId: null, revision: productQueryRevision(this.#database, 'attention.list', { conversationId: task }) }
  }

  #rows(kind: Kind, task: string | undefined, at: string, after: string, limit: number) {
    const { position, objectId, fields, from } = sources[kind]
    return this.#database.prepare(`SELECT CAST(${position} AS TEXT) AS position, ${objectId} AS objectId, c.id AS conversationId,
      r.branch_id AS branchId, CASE WHEN octet_length(c.title) <= 4096 THEN c.title END AS title, ${fields} FROM ${from}
      WHERE ${this.#where(kind, task)} AND ${position} > :after ORDER BY ${position} LIMIT :limit`)
      .all({ after: BigInt(after), limit, ...(task === undefined ? {} : { task }), ...(kind === 'question' ? {} : { now: at }) })
  }

  #project(kind: Kind, row: Row): ProductAttentionItem {
    const common = { id: `${kind}:${row.objectId}`, conversationId: row.conversationId, branchId: row.branchId, title: row.title === null ? null : excerpt(row.title), occurredAt: row.occurredAt }
    switch (kind) {
      case 'approval': return productAttentionSchema.parse({ ...common, kind, approvalId: row.objectId, expiresAt: row.expiresAt })
      case 'question': return productAttentionSchema.parse({ ...common, kind, requestId: row.objectId })
      case 'result': return productAttentionSchema.parse({ ...common, kind, resultRunId: row.objectId, status: row.status, previewText: this.#preview(row) })
    }
  }

  #preview(row: Row): string {
    const result = this.#database.prepare(`SELECT CASE WHEN octet_length(m.content_json) > 262144 THEN NULL
      WHEN json_type(m.content_json) = 'text' THEN json_extract(m.content_json, '$')
      WHEN json_type(m.content_json, '$.text') = 'text' AND NOT EXISTS (SELECT 1 FROM json_each(m.content_json)
        WHERE key NOT IN ('text','attachmentIds','modelId','providerId','state','truncated')) THEN json_extract(m.content_json, '$.text') END AS excerpt
      FROM messages m JOIN conversation_publications p ON p.message_id = m.id AND p.kind = 'message'
      WHERE m.role = 'assistant' AND m.run_id = :run AND p.run_id = :run AND p.conversation_id = :task AND m.conversation_id = :task
        AND p.branch_id = :branch AND m.branch_id = :branch ORDER BY p.sequence DESC LIMIT 1`)
      .get({ run: row.objectId!, task: row.conversationId!, branch: row.branchId! })
    return excerpt(result?.excerpt)
  }
}

function excerpt(value: SQLOutputValue | undefined) {
  return typeof value === 'string' ? searchableText(value).replace(/\s+/g, ' ').trim().slice(0, 240).replace(/[\uD800-\uDBFF]$/, '') : ''
}
