import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import type { HistorySearchHit, HistorySearchPage, HistorySearchQuery } from '../../../shared/conversation/historySearchApi'
import { Buffer } from 'node:buffer'
import { ProductProtocolError } from '../../../shared/productProtocol/errors'
import { PRODUCT_LIMITS, productByteLength } from '../../../shared/productProtocol/limits'
import { createConversationHistoryStore } from '../storage/conversationHistoryRepository'
import { hasHistorySearchBacklog } from '../storage/historySearchCache'
import { advanceHistorySearchIndex, continueHistorySearchIndex, historySearchFilter } from '../storage/historySearchIndex'
import { afterTransactionCommit, withTransaction } from '../storage/transaction'
import { SEARCH_PUBLIC_MESSAGE_SQL, searchableText } from './publicMessageText'

function readOffset(cursor: string | null, identity: string) {
  if (!cursor)
    return 0
  const [offset, scope] = cursor.split('.')
  const position = Number(offset)
  if (!Number.isSafeInteger(position) || position <= 0 || scope !== identity || cursor !== `${position}.${identity}`)
    throw new ProductProtocolError('CURSOR_EXPIRED')
  return position
}

function visibleSegments(database: DatabaseSync, conversationId: string, branchId: string) {
  if (!database.prepare('SELECT 1 FROM conversation_branches WHERE id = ? AND conversation_id = ?').get(branchId, conversationId))
    throw new ProductProtocolError('OBJECT_DELETED')
  return createConversationHistoryStore(database).lineage.listVisibleSegments(conversationId, branchId).map(({ branchId, throughMessage }) => [branchId, throughMessage?.createdAt, throughMessage?.id])
}

function segmentJoin(alias: 'd' | 'm') {
  const id = alias === 'm' ? 'id' : 'source'
  return `JOIN json_each(:segments) s ON ${alias}.branch_id = s.value ->> 0 AND (
    (s.value ->> 1) IS NULL OR (${alias}.created_at, ${alias}.${id}) <= (s.value ->> 1, s.value ->> 2))`
}

function nearestMatch(database: DatabaseSync, conversationId: string, segments: string, anchor: string) {
  const current = database.prepare(`SELECT r.ordinal - r.matches AS offset FROM history_search_documents d
    JOIN history_search_results r ON r.document = d.id WHERE d.kind = 'message' AND d.source = ?`).get(anchor)
  if (current)
    return Number(current.offset)
  const row = database.prepare(`WITH visible AS (
    SELECT m.id, ROW_NUMBER() OVER (ORDER BY s.key, m.created_at, m.id) AS position
    FROM messages m ${segmentJoin('m')}
    WHERE m.conversation_id = :conversationId AND ${SEARCH_PUBLIC_MESSAGE_SQL}
  )
  SELECT CASE WHEN v.position < a.position THEN r.ordinal - 1 ELSE r.ordinal - r.matches END AS offset
  FROM history_search_results r JOIN history_search_documents d ON d.id = r.document
  JOIN visible v ON v.id = d.source JOIN visible a ON a.id = :anchor
  ORDER BY ABS(v.position - a.position), v.position DESC LIMIT 1`).get({ conversationId, segments, anchor })
  return Number(row?.offset ?? 0)
}

const grouped = `ranked AS (
  SELECT id, conversation_id, created_at,
    MAX(score) OVER per_task AS relevance,
    SUM(kind = 'message') OVER per_task AS matches,
    ROW_NUMBER() OVER (PARTITION BY conversation_id ORDER BY kind = 'message' DESC, score DESC, created_at DESC, source DESC) AS position
  FROM hits WINDOW per_task AS (PARTITION BY conversation_id)
), results AS (
  SELECT id, conversation_id, matches, relevance, created_at FROM ranked WHERE position = 1
)`

const lastRanking = new WeakMap<DatabaseSync, { identity: string, total: number }>()

function rankHistoryHits(database: DatabaseSync, input: HistorySearchQuery, query: string, index: ReturnType<typeof advanceHistorySearchIndex>, segments?: string) {
  const { spaceId, scope, conversationId } = input
  const params: Record<string, SQLInputValue> = { query }
  const where = [
    'c.deleted_at IS NULL',
    'c.active_branch_id IS NOT NULL',
    scope === 'archived' ? 'c.archived_at IS NOT NULL' : 'c.archived_at IS NULL',
    'NOT EXISTS (SELECT 1 FROM history_search_pending p WHERE p.kind = d.kind AND p.source = d.source)',
  ]
  if (spaceId !== undefined) {
    params.spaceId = spaceId
    where.push('c.space_id IS :spaceId')
  }
  if (conversationId) {
    params.conversationId = conversationId
    where.push(`d.conversation_id = :conversationId AND d.kind = 'message'`)
  }
  let lineage = ''
  if (segments) {
    params.segments = segments
    lineage = segmentJoin('d')
  }
  const filter = index.accelerated ? historySearchFilter(query) : null
  let documents = 'history_search_documents d'
  if (index.sources) {
    params.sources = index.sources
    documents = `(SELECT id FROM history_search_documents WHERE indexed = 0
      UNION ALL SELECT d.id FROM json_each(:sources) j CROSS JOIN history_search_documents d
        ON d.kind = 'message' AND d.source = j.value WHERE d.indexed = 1
    ) f CROSS JOIN history_search_documents d ON d.id = f.id`
  }
  else if (filter) {
    params.phrase = filter.phrase
    documents = 'history_search_fts(:phrase) f CROSS JOIN history_search_documents d ON d.id = f.rowid'
  }
  if (!filter || filter.verify)
    where.push('instr(d.folded, :query) > 0')
  const byMatch = input.matchIndex !== undefined || !!input.nearMessageId
  const order = conversationId ? 'segment DESC, created_at DESC, source DESC' : 'relevance DESC, created_at DESC, conversation_id DESC'
  const projection = byMatch
    ? `(length(CAST(d.folded AS BLOB)) - length(CAST(replace(d.folded, :query, '') AS BLOB))) / length(CAST(:query AS BLOB)) AS occurrences`
    : `CASE WHEN d.kind = 'message' THEN d.role = 'user'
        WHEN d.folded = :query THEN 4 WHEN instr(d.folded, :query) = 1 THEN 3 ELSE 2 END AS score`
  const sql = `WITH hits AS (
    SELECT d.id, d.kind, d.source, d.conversation_id, d.created_at, ${lineage ? 's.key' : '0'} AS segment,
      ${projection}
    FROM ${documents}
    JOIN conversations c ON c.id = d.conversation_id ${lineage}
    WHERE ${where.join(' AND ')}
  )`
  // A message occupies (ordinal - matches, ordinal] in the occurrence index.
  const insert = byMatch
    ? `INSERT INTO history_search_results(ordinal, document, matches)
       SELECT SUM(occurrences) OVER (ORDER BY segment, created_at, source), id, occurrences FROM hits`
    : `, ${conversationId ? 'results AS (SELECT *, 1 AS matches FROM hits)' : grouped}
       INSERT INTO history_search_results(document, matches)
       SELECT id, matches FROM results ORDER BY ${order}`
  lastRanking.delete(database)
  database.exec('DELETE FROM history_search_results')
  const result = database.prepare(`${sql} ${insert}`).run(params)
  return byMatch ? Number(database.prepare('SELECT MAX(ordinal) AS total FROM history_search_results').get()!.total) : Number(result.changes)
}

export function searchHistory(database: DatabaseSync, input: HistorySearchQuery, instance: string): HistorySearchPage {
  return withTransaction(database, () => {
    const { spaceId, scope, conversationId, branchId, matchIndex, nearMessageId } = input
    const byMatch = matchIndex !== undefined || !!nearMessageId
    const query = input.query.toLowerCase()
    const index = advanceHistorySearchIndex(database, input.cursor ? undefined : query, conversationId)
    const { indexing, revision, ftsAfter } = index
    if (indexing || ftsAfter !== null || hasHistorySearchBacklog(database))
      continueHistorySearchIndex(database)
    const identity = Buffer.from(JSON.stringify([instance, revision, query, scope, spaceId === undefined ? [] : spaceId, conversationId, branchId])).toString('base64url') + (byMatch ? ':matches' : '')
    const pageOffset = readOffset(input.cursor, identity)
    const segments = branchId && conversationId ? JSON.stringify(visibleSegments(database, conversationId, branchId)) : undefined
    const previous = pageOffset || byMatch ? lastRanking.get(database) : undefined
    const total = previous?.identity === identity ? previous.total : rankHistoryHits(database, input, query, index, segments)
    let offset = pageOffset
    if (nearMessageId && conversationId && segments && !indexing && total > 1)
      offset = nearestMatch(database, conversationId, segments, nearMessageId)
    else if (matchIndex !== undefined)
      offset = Math.min(matchIndex, Math.max(0, total - 1))
    const rows = database.prepare(`SELECT page.ordinal, page.matches, d.kind, d.source, d.role, d.created_at, c.id, c.title, c.space_id,
      COALESCE(d.branch_id, c.active_branch_id) AS branch_id,
      CASE WHEN d.kind = 'message' THEN substr(COALESCE(d.original, d.folded), MAX(1, instr(d.folded, :query) - 40), 320) END AS snippet
    FROM history_search_results page JOIN history_search_documents d ON d.id = page.document JOIN conversations c ON c.id = d.conversation_id
    WHERE page.ordinal > :offset ORDER BY page.ordinal LIMIT :limit`).all({ query, offset, limit: byMatch ? 1 : input.limit })
    const items: HistorySearchHit[] = []
    let size = 0
    for (const row of rows) {
      const identity = {
        conversationId: String(row.id),
        branchId: branchId ?? String(row.branch_id),
        title: row.title === null ? null : searchableText(String(row.title)),
        spaceId: row.space_id as string | null,
        createdAt: String(row.created_at),
        matchCount: Number(row.matches),
      }
      const hit: HistorySearchHit = row.kind === 'task'
        ? { kind: 'task', ...identity }
        : { kind: 'message', ...identity, messageId: String(row.source), role: row.role as 'user' | 'assistant', snippet: String(row.snippet).slice(0, 320).replace(/[\uD800-\uDBFF]$/, '') }
      size += productByteLength(JSON.stringify(hit)) + 1
      if (size > PRODUCT_LIMITS.pageBytes - 8192) {
        if (!items.length)
          throw new ProductProtocolError('PAGE_TOO_LARGE')
        break
      }
      items.push(hit)
    }
    const position = offset + items.length
    const nextCursor = !byMatch && !indexing && position < total ? `${position}.${identity}` : null
    if (previous?.identity !== identity) {
      afterTransactionCommit(database, () => {
        if (nextCursor || (byMatch && !indexing))
          lastRanking.set(database, { identity, total })
        else
          lastRanking.delete(database)
      }, () => lastRanking.delete(database))
    }
    const match = byMatch && rows[0] ? { start: Number(rows[0].ordinal) - Number(rows[0].matches), index: offset } : undefined
    return { items, total, indexing, nextCursor, ...(match ? { match } : {}) }
  })
}
