import type { DatabaseSync } from 'node:sqlite'
import type { PublicConversationMaterial } from '../conversations/publicConversationContext'
import type { BuddyRunEvent } from '../events/BuddyRunEvent'
import { buddyRunOutputPayloadSchema } from '../../../shared/runs/runOutput'
import { publicConversationMaterialSchema, readPublicMessageReferences, readPublicMessageText } from '../conversations/publicConversationContext'
import { createConversationHistoryStore, isWithinMessageBoundary } from './conversationHistoryRepository'

export function createConversationPublicationRepository(database: DatabaseSync) {
  const history = createConversationHistoryStore(database)
  const select = `SELECT publications.source_id AS sourceId, publications.sequence,
    publications.branch_id AS branchId, publications.run_id AS runId,
    publications.source_sequence AS sourceSequence, publications.author_actor_id AS actorId,
    publications.kind, publications.message_id AS messageId, messages.role, messages.created_at AS createdAt, messages.content_json AS contentJson,
    run_events.payload_json AS outputJson
    FROM conversation_publications publications
    LEFT JOIN messages ON messages.id = publications.message_id AND messages.conversation_id = publications.conversation_id
      AND messages.branch_id = publications.branch_id AND publications.kind = 'message'
    LEFT JOIN run_events ON run_events.run_id = publications.run_id AND run_events.sequence = publications.source_sequence AND publications.kind = 'output'
    WHERE publications.conversation_id = ? AND publications.sequence <= ?`
  const rows = database.prepare(`${select} ORDER BY publications.sequence`)
  const outputs = database.prepare(`${select} AND publications.kind = 'output' ORDER BY publications.sequence`)
  const byMessage = database.prepare(`SELECT p.sequence, p.branch_id AS branchId, p.author_actor_id AS actorId,
      p.message_id AS messageId, m.created_at AS createdAt
    FROM conversation_publications p INDEXED BY conversation_publications_message
    JOIN messages m ON m.id = p.message_id AND m.conversation_id = p.conversation_id AND m.branch_id = p.branch_id
    WHERE p.conversation_id = ? AND p.sequence <= ? AND p.message_id = ? AND p.kind = 'message'
      AND m.role IN ('user', 'assistant') ORDER BY p.sequence LIMIT 1`)
  const boundary = database.prepare('SELECT sequence FROM conversation_publications WHERE message_id = ?')
  const head = database.prepare('SELECT sequence FROM conversation_public_heads WHERE conversation_id = ?')

  function visibleSegments(conversationId: string, branchId: string, throughSequence: number) {
    return new Map(history.lineage.listVisibleSegments(conversationId, branchId).map(({ branchId, throughMessage }) => {
      const ceiling = throughMessage ? Number(boundary.get(throughMessage.id)?.sequence ?? 0) : throughSequence
      return [branchId, { throughMessage, ceiling }]
    }))
  }

  function visibleRows(conversationId: string, branchId: string, throughSequence: number, query: typeof rows) {
    const segments = visibleSegments(conversationId, branchId, throughSequence)
    const candidates = query.all(conversationId, throughSequence) as unknown as PublicationRow[]
    return candidates.filter((row) => {
      const segment = segments.get(row.branchId)
      if (!segment || row.sequence > segment.ceiling)
        return false
      return row.kind === 'output' || ((row.role === 'user' || row.role === 'assistant')
        && isWithinMessageBoundary(row.createdAt!, row.messageId!, segment.throughMessage))
    })
  }

  function projectMaterials(conversationId: string, visible: PublicationRow[]): PublicConversationMaterial[] {
    const ids = new Set<string>()
    const references = new Map<PublicationRow, string[]>()
    for (const row of visible) {
      if (!row.outputJson)
        continue
      const output = buddyRunOutputPayloadSchema.safeParse(JSON.parse(row.outputJson))
      if (!output.success)
        continue
      const ordered = [...new Set(output.data.artifactIds)]
      references.set(row, ordered)
      for (const id of ordered)
        ids.add(id)
    }
    const artifacts = new Map<string, { artifactId: string, kind: string, name: string }>()
    if (ids.size) {
      const query = database.prepare('SELECT id AS artifactId, name, kind FROM artifacts WHERE conversation_id = ? AND id IN (SELECT value FROM json_each(?))')
      for (const row of query.iterate(conversationId, JSON.stringify([...ids]))) {
        const { artifactId, kind, name } = row as { artifactId: string, kind: string, name: string }
        artifacts.set(artifactId, { artifactId, kind, name })
      }
    }
    return visible.flatMap((row) => {
      const source = { sourceId: row.sourceId, sequence: row.sequence, branchId: row.branchId, runId: row.runId, sourceSequence: row.sourceSequence, actorId: row.actorId }
      if (row.kind === 'message' && (row.role === 'user' || row.role === 'assistant')) {
        const content = JSON.parse(row.contentJson!)
        const resources = row.role === 'user' ? readPublicMessageReferences(content) : []
        return [publicConversationMaterialSchema.parse({ ...source, kind: 'message', messageId: row.messageId, role: row.role, text: readPublicMessageText(content, row.role, row.messageId ?? undefined), ...(resources.length ? { references: resources } : {}) })]
      }
      const items = (references.get(row) ?? []).flatMap(id => artifacts.get(id) ?? [])
      return items.length ? [publicConversationMaterialSchema.parse({ ...source, kind: 'output', artifacts: items })] : []
    })
  }

  function getPublicSequence(conversationId: string): number {
    return Number(head.get(conversationId)?.sequence ?? 0)
  }

  return {
    getPublicSequence,
    getMessagePublicSequence(conversationId: string, messageId: string): number {
      const row = database.prepare('SELECT sequence FROM conversation_publications WHERE conversation_id = ? AND message_id = ?').get(conversationId, messageId) as { sequence: number } | undefined
      if (!row)
        throw new Error('Public conversation message is missing')
      return row.sequence
    },
    listPublicBranchIds: (conversationId: string, branchId: string) => history.lineage.listVisibleSegments(conversationId, branchId).map(segment => segment.branchId),
    getPublicSnapshot(runId: string): number {
      const row = database.prepare('SELECT public_sequence AS sequence FROM run_public_snapshots WHERE run_id = ?').get(runId) as { sequence: number } | undefined
      if (!row)
        throw new Error('Execution public snapshot is missing')
      return row.sequence
    },
    getRunPublicBoundary(runId: string, position: 'before' | 'after'): number {
      const row = database.prepare(`SELECT snapshots.public_sequence AS snapshot,
        (SELECT sequence FROM conversation_publications WHERE message_id = runs.triggering_message_id) AS inputSequence,
        (SELECT MAX(sequence) FROM conversation_publications WHERE run_id = runs.id) AS outputSequence
        FROM runs INNER JOIN run_public_snapshots snapshots ON snapshots.run_id = runs.id WHERE runs.id = ?`).get(runId) as { snapshot: number, inputSequence: number | null, outputSequence: number | null } | undefined
      if (!row)
        throw new Error('Execution public snapshot is missing')
      return position === 'before' ? row.inputSequence === null ? row.snapshot : Math.max(0, row.inputSequence - 1) : Math.max(row.snapshot, row.outputSequence ?? 0)
    },
    findMessageAuthor(conversationId: string, branchId: string, messageId: string): string | null {
      const sequence = getPublicSequence(conversationId)
      const segments = visibleSegments(conversationId, branchId, sequence)
      const row = byMessage.get(conversationId, sequence, messageId) as { branchId: string, createdAt: string, sequence: number, actorId: string | null } | undefined
      if (!row)
        return null
      const segment = segments.get(row.branchId)
      if (!segment || row.sequence > segment.ceiling || !isWithinMessageBoundary(row.createdAt, messageId, segment.throughMessage))
        return null
      return row.actorId
    },
    listPublishedArtifactIds(conversationId: string, branchId: string): string[] {
      const sequence = getPublicSequence(conversationId)
      const visible = visibleRows(conversationId, branchId, sequence, outputs)
      const ids = new Set<string>()
      for (const material of projectMaterials(conversationId, visible)) {
        if (material.kind === 'output') {
          for (const item of material.artifacts)
            ids.add(item.artifactId)
        }
      }
      return [...ids]
    },
    listPublications(conversationId: string, branchId: string, throughSequence = getPublicSequence(conversationId)): PublicConversationMaterial[] {
      const visible = visibleRows(conversationId, branchId, throughSequence, rows)
      return projectMaterials(conversationId, visible)
    },
    reconcilePublicCursor(threadId: string, branchId: string, sequence: number, contextEntryId: string): void {
      database.prepare(`INSERT INTO actor_public_cursors (thread_id, branch_id, public_sequence, context_entry_id) VALUES (?, ?, ?, ?)
        ON CONFLICT(thread_id, branch_id) DO UPDATE SET public_sequence = excluded.public_sequence, context_entry_id = excluded.context_entry_id`)
        .run(threadId, branchId, sequence, contextEntryId)
    },
    findPublicCursor(threadId: string, branchId: string): { sequence: number, contextEntryId: string } | null {
      return database.prepare('SELECT public_sequence AS sequence, context_entry_id AS contextEntryId FROM actor_public_cursors WHERE thread_id = ? AND branch_id = ?')
        .get(threadId, branchId) as { sequence: number, contextEntryId: string } | undefined ?? null
    },
  }
}

export function projectConversationPublication(database: DatabaseSync, event: BuddyRunEvent): void {
  if (event.type === 'message.completed' || event.type === 'message.interrupted') {
    const payload = event.payload as { messageId?: unknown }
    if (typeof payload?.messageId === 'string') {
      database.prepare('UPDATE conversation_publications SET source_sequence = ? WHERE message_id = ? AND run_id = ?')
        .run(event.sequence, payload.messageId, event.runId)
    }
    return
  }
  if (event.type !== 'output.produced')
    return
  if (!buddyRunOutputPayloadSchema.safeParse(event.payload).success)
    return
  database.prepare(`INSERT INTO conversation_publications (source_id, conversation_id, branch_id, sequence, kind, run_id, source_sequence, author_actor_id)
    SELECT ?, runs.conversation_id, runs.branch_id, COALESCE(heads.sequence, 0) + 1, 'output', runs.id, ?, runs.buddy_id
    FROM runs LEFT JOIN conversation_public_heads heads ON heads.conversation_id = runs.conversation_id
    WHERE runs.id = ? AND runs.execution_kind IN ('root', 'actor_child')
    ON CONFLICT(source_id) DO NOTHING`).run(`output:${event.runId}:${event.sequence}`, event.sequence, event.runId)
}

interface PublicationRow {
  sourceId: string
  sequence: number
  branchId: string
  runId: string | null
  sourceSequence: number | null
  actorId: string | null
  kind: 'message' | 'output'
  messageId: string | null
  role: string | null
  createdAt: string | null
  contentJson: string | null
  outputJson: string | null
}
