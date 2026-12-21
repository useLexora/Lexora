import type { DatabaseSync } from 'node:sqlite'
import type { VisibleConversationBranchSegment } from './conversationHistoryRepository'
import type { RunStatus } from './runRecord'

interface Root {
  id: string
  input: string
  status: RunStatus
}

interface Header {
  id: string
  role: string
  rootId: string | null
  createdAt: string
  sequence: number | null
}

// A lineage pointer can represent only a prefix. A cut through two overlapping roots
// is safe only once both turns are wholly on one side of it.
export function findStableConversationForkPoint(database: DatabaseSync, conversationId: string, segments: VisibleConversationBranchSegment[], publicMessage: string, forkTime: string): string | null {
  const roots = new Map<string, Root>()
  const latest = new Map<string, Root>()
  const clipped = new Set<string>()
  const headers: Header[] = []
  const candidates = new Set<string>()
  const branchRoots = database.prepare(`SELECT id, triggering_message_id AS input, status FROM runs
    WHERE conversation_id = ? AND branch_id = ? AND execution_kind = 'root' ORDER BY rowid`)
  const ownedMessages = `FROM messages LEFT JOIN runs owner ON owner.id = messages.run_id
    WHERE messages.conversation_id = ? AND messages.branch_id = ? AND messages.role IN ('user', 'assistant') AND ${publicMessage}`
  const publication = 'SELECT sequence FROM conversation_publications WHERE kind = \'message\' AND message_id = '
  const sequenceOf = database.prepare(`${publication}?`)
  const selectHeaders = `SELECT messages.id, messages.role, messages.created_at AS createdAt, owner.root_run_id AS rootId,
    (${publication}messages.id) AS sequence ${ownedMessages}`
  const order = 'ORDER BY messages.created_at, messages.id'
  const list = database.prepare(`${selectHeaders} ${order}`)
  const listThrough = database.prepare(`${selectHeaders} AND (messages.created_at, messages.id) <= (?, ?) ${order}`)
  const rootsAfter = database.prepare(`SELECT DISTINCT owner.root_run_id AS id ${ownedMessages}
    AND owner.root_run_id IS NOT NULL AND (messages.created_at, messages.id) > (?, ?)`)
  const steers = database.prepare(`SELECT json_extract(q.prepared_json, '$.userMessageId') AS id, r.root_run_id AS rootId
    FROM chat_queue q JOIN runs r ON r.id = q.run_id AND r.conversation_id = q.conversation_id AND r.branch_id = q.branch_id
    JOIN runs root ON root.id = r.root_run_id AND root.execution_kind = 'root'
    WHERE q.conversation_id = ? AND q.branch_id = ? AND q.state = 'sent'
      AND json_extract(q.prepared_json, '$.userMessageId') <> root.triggering_message_id`)
  let ancestorsRepresentable = true
  for (const { branchId, throughMessage } of segments) {
    for (const row of branchRoots.iterate(conversationId, branchId)) {
      const root = row as unknown as Root
      roots.set(root.id, root)
      latest.set(root.input, root)
    }
    const inputs = new Map(Array.from(steers.iterate(conversationId, branchId), row => [String(row.id), String(row.rootId)]))
    const scope = [conversationId, branchId]
    const bound = throughMessage ? [throughMessage.createdAt, throughMessage.id] : null
    if (bound) {
      for (const row of rootsAfter.iterate(...scope, ...bound)) clipped.add(String(row.id))
    }
    const start = headers.length
    const ceiling = throughMessage ? Number(sequenceOf.get(throughMessage.id)?.sequence ?? 0) : Infinity
    // The message cursor and the publication watermark must describe the same prefix.
    let highest = 0
    for (const row of bound ? listThrough.iterate(...scope, ...bound) : list.iterate(...scope)) {
      const header = row as unknown as Header
      headers.push({ ...header, rootId: header.rootId ?? (header.role === 'user' ? inputs.get(header.id) ?? null : null) })
      highest = Math.max(highest, header.sequence ?? Infinity)
      if (ancestorsRepresentable && header.sequence === highest && highest <= ceiling && header.createdAt < forkTime)
        candidates.add(header.id)
    }
    let lowestLater = Infinity
    for (let index = headers.length - 1; index >= start; index--) {
      const header = headers[index]!
      if (header.sequence !== null) {
        if (header.sequence >= lowestLater)
          candidates.delete(header.id)
        lowestLater = Math.min(lowestLater, header.sequence)
      }
    }
    if (highest > ceiling)
      ancestorsRepresentable = false
  }

  const visibleInputs = new Set(headers.filter(row => row.role === 'user').map(row => row.id))
  const spans = new Map<string, { end: number, blocked: boolean }>()
  const blocked = (root: Root | undefined) => !root || root.status === 'queued' || root.status === 'running' || clipped.has(root.id)
  const keys = headers.map((header, index) => {
    const owner = header.rootId ? roots.get(header.rootId) : undefined
    const key = owner?.input ?? header.id
    const effective = latest.get(key)
    const span = spans.get(key)
    spans.set(key, { end: index, blocked: !!span?.blocked || !visibleInputs.has(key) || blocked(effective) || (header.rootId !== null && blocked(owner)) })
    return key
  })
  const firstBlocked = keys.findIndex(key => spans.get(key)!.blocked)
  const blockedAt = headers[firstBlocked]?.createdAt
  let cut: string | null = null
  let through = -1
  for (const [index, key] of keys.entries()) {
    const span = spans.get(key)!
    if (span.blocked)
      break
    through = Math.max(through, span.end)
    const header = headers[index]!
    if (index === through && latest.get(key)?.status === 'completed' && candidates.has(header.id) && header.createdAt !== blockedAt)
      cut = header.id
  }
  return cut
}
