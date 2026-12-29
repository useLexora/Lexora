import type { DatabaseSync } from 'node:sqlite'
import type { AttachmentPersistenceRepository } from './attachmentPersistenceRepository'
import { isAbsolute, normalize, sep } from 'node:path'
import { createAttachmentPersistenceRepository } from './attachmentPersistenceRepository'
import { withTransaction } from './transaction'

export interface AttachmentRecord {
  nameSource?: 'file' | 'clipboard'
  sourcePath?: string
  conversationId: string | null
  createdAt: string
  draftId: string | null
  id: string
  messageId: string | null
  mimeType: string
  name: string
  sizeBytes: number
  storedPath: string
}

export type AttachmentStorageEntry = Pick<AttachmentRecord, 'id' | 'draftId' | 'storedPath' | 'sizeBytes'> & { catalogued: number }

export interface AttachmentRepository {
  persistence?: AttachmentPersistenceRepository
  create: (record: AttachmentRecord) => AttachmentRecord
  findById: (id: string) => AttachmentRecord | null
  findVisibleById: (id: string) => AttachmentRecord | null
  listAll: () => AttachmentRecord[]
  listForReconciliation: () => AttachmentStorageEntry[]
  listComposerDraftIds: () => string[]
  listDraftsBefore: (createdBefore: string) => AttachmentRecord[]
  listIdsForDraft: (draftId: string) => string[]
  listForConversation: (conversationId: string) => AttachmentRecord[]
  listForConversationByIds: (conversationId: string, ids: readonly string[]) => AttachmentRecord[]
  listForMessages: (conversationId: string, messageIds: readonly string[]) => AttachmentRecord[]
  ownedStoredPaths: (paths: readonly string[]) => ReadonlySet<string>
  removeDraft: (id: string) => boolean
  removeDrafts: (ids: readonly string[]) => number
}

interface AttachmentRow {
  name_source: 'file' | 'clipboard'
  source_path: string | null
  conversation_id: string | null
  created_at: string
  draft_id: string | null
  id: string
  message_id: string | null
  mime_type: string
  name: string
  size_bytes: number
  stored_path: string
}

export function createAttachmentRepository(database: DatabaseSync): AttachmentRepository {
  const selection = `
    SELECT attachments.*, messages.conversation_id
    FROM attachments
    LEFT JOIN messages ON messages.id = attachments.message_id
  `
  const find = database.prepare(`${selection} WHERE attachments.id = ?`)
  const findVisible = database.prepare(`
    ${selection}
    LEFT JOIN conversations ON conversations.id = messages.conversation_id
    WHERE attachments.id = ?
      AND (attachments.draft_id IS NOT NULL OR conversations.deleted_at IS NULL)
  `)
  const insert = database.prepare(`
    INSERT INTO attachments (
      id, draft_id, message_id, stored_path, name, mime_type, size_bytes, created_at, name_source, source_path
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const listAll = database.prepare(`${selection} ORDER BY attachments.created_at, attachments.id`)
  const listIdsForDraft = database.prepare('SELECT id FROM attachments WHERE draft_id = ? ORDER BY created_at, id')
  const allStoredPaths = database.prepare('SELECT stored_path FROM attachments')
  const posixStoredPaths = database.prepare(`
    SELECT stored_path FROM attachments WHERE stored_path IN (SELECT value FROM json_each(?))
    UNION ALL
    SELECT stored_path FROM attachments
    WHERE instr(stored_path, '//') OR instr(stored_path || '/', '/./') OR instr(stored_path || '/', '/../')
  `)
  const listDraftsBefore = database.prepare(`
    ${selection}
    WHERE attachments.draft_id IS NOT NULL AND attachments.created_at < ?
      AND NOT EXISTS (SELECT 1 FROM chat_queue WHERE chat_queue.id = attachments.draft_id AND chat_queue.state IN ('waiting', 'paused'))
    ORDER BY attachments.created_at, attachments.id
  `)
  const listForConversation = database.prepare(`
    ${selection}
    WHERE messages.conversation_id = ?
    ORDER BY attachments.created_at, attachments.id
  `)
  const listForConversationByIds = database.prepare(`
    SELECT attachments.*, messages.conversation_id FROM attachments
    CROSS JOIN messages ON messages.id = attachments.message_id
    WHERE attachments.id IN (SELECT value FROM json_each(?)) AND messages.conversation_id = ?
  `)
  const listForMessages = database.prepare(`
    SELECT attachments.*, messages.conversation_id FROM attachments
    CROSS JOIN messages ON messages.id = attachments.message_id
    WHERE attachments.message_id IN (SELECT value FROM json_each(?)) AND messages.conversation_id = ?
    ORDER BY attachments.created_at, attachments.id
  `)
  const removeDraft = database.prepare(`
    DELETE FROM attachments WHERE id = ? AND draft_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM chat_queue WHERE chat_queue.id = attachments.draft_id AND chat_queue.state IN ('waiting', 'paused'))
  `)

  const persistence = database.prepare('SELECT 1 FROM sqlite_master WHERE type = \'table\' AND name = \'managed_files\'').get() ? createAttachmentPersistenceRepository(database) : undefined
  return {
    persistence,
    create(record) {
      return withTransaction(database, () => {
        insert.run(
          record.id,
          record.draftId,
          record.messageId,
          record.storedPath,
          record.name,
          record.mimeType,
          record.sizeBytes,
          record.createdAt,
          record.nameSource ?? 'file',
          record.sourcePath ?? null,
        )
        return requireAttachment(find.get(record.id), record.id)
      })
    },
    findById(id) {
      const row = find.get(id) as AttachmentRow | undefined
      return row ? toAttachment(row) : null
    },
    findVisibleById(id) {
      const row = findVisible.get(id) as AttachmentRow | undefined
      return row ? toAttachment(row) : null
    },
    listAll() {
      return (listAll.all() as unknown as AttachmentRow[]).map(toAttachment)
    },
    listForReconciliation() {
      const catalogued = persistence ? 'EXISTS (SELECT 1 FROM managed_files WHERE path = attachments.stored_path)' : '1'
      return database.prepare(`SELECT id, draft_id AS draftId, stored_path AS storedPath, size_bytes AS sizeBytes,
        ${catalogued} AS catalogued FROM attachments ORDER BY created_at, id`).all() as AttachmentStorageEntry[]
    },
    listComposerDraftIds() {
      return (database.prepare('SELECT id FROM composer_drafts').all() as { id: string }[]).map(row => row.id)
    },
    listDraftsBefore(createdBefore) {
      return (listDraftsBefore.all(createdBefore) as unknown as AttachmentRow[])
        .map(toAttachment)
    },
    listIdsForDraft(draftId) {
      return (listIdsForDraft.all(draftId) as { id: string }[]).map(row => row.id)
    },
    listForConversation(conversationId) {
      return (listForConversation.all(conversationId) as unknown as AttachmentRow[])
        .map(toAttachment)
    },
    listForConversationByIds(conversationId, ids) {
      if (!ids.length)
        return []
      const rows = listForConversationByIds.all(JSON.stringify([...new Set(ids)]), conversationId)
      return (rows as unknown as AttachmentRow[]).map(toAttachment)
    },
    listForMessages(conversationId, messageIds) {
      if (!messageIds.length)
        return []
      const rows = listForMessages.all(JSON.stringify([...new Set(messageIds)]), conversationId)
      return (rows as unknown as AttachmentRow[]).map(toAttachment)
    },
    ownedStoredPaths(paths) {
      const candidates = new Set(paths.map(path => normalize(path)))
      const owned = new Set<string>()
      if (!candidates.size)
        return owned
      const rows = sep === '/' && paths.every(path => isAbsolute(path))
        ? posixStoredPaths.all(JSON.stringify([...candidates]))
        : allStoredPaths.all()
      for (const row of rows as { stored_path: string }[]) {
        const path = normalize(row.stored_path)
        if (candidates.has(path))
          owned.add(path)
      }
      return owned
    },
    removeDraft(id) {
      return withTransaction(database, () => Number(removeDraft.run(id).changes) === 1)
    },
    removeDrafts(ids) {
      return withTransaction(database, () => ids.reduce((count, id) => count + Number(removeDraft.run(id).changes), 0))
    },
  }
}

function requireAttachment(value: unknown, id: string): AttachmentRecord {
  const row = value as AttachmentRow | undefined
  if (!row)
    throw new Error(`Lexora Buddy attachment was not persisted: ${id}`)
  return toAttachment(row)
}

function toAttachment(row: AttachmentRow): AttachmentRecord {
  return {
    conversationId: row.conversation_id,
    createdAt: row.created_at,
    draftId: row.draft_id,
    id: row.id,
    messageId: row.message_id,
    mimeType: row.mime_type,
    name: row.name,
    nameSource: row.name_source,
    sourcePath: row.source_path ?? undefined,
    sizeBytes: row.size_bytes,
    storedPath: row.stored_path,
  }
}
