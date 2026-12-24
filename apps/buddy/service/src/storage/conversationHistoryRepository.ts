import type { DatabaseSync } from 'node:sqlite'
import type { LocalConversationBranch } from '../../../shared/conversation/conversationApi'
import { Buffer } from 'node:buffer'
import { findStableConversationForkPoint } from './conversationForkPoint'
import { withTransaction } from './database'

export type MessageRole = 'user' | 'assistant' | 'tool'

export interface ConversationBranchRecord {
  id: string
  conversationId: string
  parentBranchId: string | null
  forkedFromMessageId: string | null
  createdAt: string
}

export interface MessageRecord {
  id: string
  conversationId: string
  branchId: string
  runId: string | null
  role: MessageRole
  content: unknown
  createdAt: string
}

interface MessageWindow {
  message: MessageRecord
  before: MessageRecord[]
  after: MessageRecord[]
}

export interface MessagePageRecord {
  items: MessageRecord[]
  nextBeforeMessageId: string | null
}

export interface ListMessagePageOptions {
  beforeMessageId?: string | null
  limit: number
}

export interface CreateBranchInput {
  id: string
  conversationId: string
  parentBranchId: string | null
  forkedFromMessageId: string | null
  createdAt: string
  activate: boolean
}

export interface CreateMessageInput {
  id: string
  conversationId: string
  branchId: string
  runId: string | null
  role: MessageRole
  content: unknown
  createdAt: string
}

export interface ActivateConversationBranchInput {
  branchId: string
  conversationId: string
  updatedAt: string
}

export interface ConversationHistoryRepository {
  forkBranch: (input: { id: string, conversationId: string, sourceBranchId: string, createdAt: string }) => ConversationBranchRecord
  createBranch: (input: CreateBranchInput) => ConversationBranchRecord
  createMessage: (input: CreateMessageInput) => MessageRecord
  findMessageById: (id: string, scope?: { conversationId: string, branchId: string }) => MessageRecord | null
  findVisibleMessageRole: (conversationId: string, branchId: string, messageId: string) => MessageRole | null
  findMessageWindow: (conversationId: string, branchId: string, messageId: string, limits: { before: number, after: number }) => MessageWindow | null
  findMessageIdAtOffset: (conversationId: string, branchId: string, offset: number) => string | null
  listVisibleTreeRunIds: (conversationId: string, branchId: string) => string[]
  listVisibleRootIds: (conversationId: string, branchId: string, rootRunIds?: readonly string[]) => string[]
  hasBranch: (conversationId: string, branchId: string) => boolean
  listResourceMessages: (conversationId: string, branchId: string) => Array<MessageRecord & { messageNumber: number }>
  listBranchMessages: (conversationId: string, branchId: string) => MessageRecord[]
  listBranches: (conversationId: string, options?: { navigation: boolean }) => LocalConversationBranch[]
  listMessagePage: (
    conversationId: string,
    branchId: string,
    options: ListMessagePageOptions,
  ) => MessagePageRecord
  listMessages: (conversationId: string, branchId: string, limit?: number) => MessageRecord[]
}

export interface VisibleConversationBranchSegment {
  branchId: string
  throughMessage: {
    createdAt: string
    id: string
  } | null
}

export interface ConversationBranchLineage {
  listVisibleSegments: (
    conversationId: string,
    branchId: string,
  ) => VisibleConversationBranchSegment[]
}

export interface ConversationHistoryStore {
  activateBranch: (input: ActivateConversationBranchInput) => void
  insertRootBranch: (input: {
    branchId: string
    conversationId: string
    createdAt: string
  }) => void
  lineage: ConversationBranchLineage
  repository: ConversationHistoryRepository
}

interface ConversationStateRow {
  active_branch_id: string | null
  deleted_at: string | null
}

interface BranchRow {
  id: string
  conversation_id: string
  parent_branch_id: string | null
  forked_from_message_id: string | null
  created_at: string
}

interface MessageRow {
  id: string
  conversation_id: string
  branch_id: string
  run_id: string | null
  role: MessageRole
  content_json: string
  created_at: string
}

type MessagePositionRow = Pick<MessageRow, 'id' | 'conversation_id' | 'branch_id' | 'created_at' | 'role'>

const publicMessage = `(messages.run_id IS NULL OR EXISTS (SELECT 1 FROM conversation_publications WHERE message_id = messages.id) OR EXISTS (SELECT 1 FROM runs WHERE runs.id = messages.run_id AND (runs.execution_kind = 'root' OR (runs.execution_kind = 'actor_child' AND messages.role = 'assistant'))))`

const withinSegment = `messages.branch_id = json_extract(segment.value, '$.branchId')
  AND (json_extract(segment.value, '$.throughMessage') IS NULL
    OR (messages.created_at, messages.id) <= (json_extract(segment.value, '$.throughMessage.createdAt'), json_extract(segment.value, '$.throughMessage.id')))`

const visibleRunMessage = `messages.conversation_id = r.conversation_id AND ${publicMessage}
  AND EXISTS (SELECT 1 FROM json_each(:segments) segment WHERE ${withinSegment})`

const visibleTimelineRun = `(
  (r.branch_id = :branch AND EXISTS (
    SELECT 1 FROM messages WHERE messages.id = r.triggering_message_id AND messages.role = 'user' AND ${visibleRunMessage}
  ))
  OR EXISTS (SELECT 1 FROM messages INDEXED BY idx_messages_run WHERE messages.run_id = r.id AND ${visibleRunMessage})
)`

interface BranchVersionRow extends BranchRow {
  fork_branch_id: string | null
  original_input_id: string | null
  first_message_id: string | null
  first_role: MessageRole | null
  has_run: number
  is_retry: number
}

export function listBranchVersions(database: DatabaseSync, conversationId: string, ids?: readonly string[]): LocalConversationBranch[] {
  const rows = database.prepare(`
    SELECT b.*, fork.branch_id AS fork_branch_id, first.id AS first_message_id, first.role AS first_role,
      (SELECT CASE WHEN role = 'user' THEN id END FROM messages
        WHERE conversation_id = b.conversation_id AND branch_id = fork.branch_id
          AND (created_at, id) > (fork.created_at, fork.id) AND role <> 'tool' AND ${publicMessage}
        ORDER BY created_at, id LIMIT 1) AS original_input_id,
      EXISTS (SELECT 1 FROM runs r WHERE r.conversation_id = b.conversation_id
        AND r.branch_id = b.id AND r.execution_kind = 'root') AS has_run,
      EXISTS (SELECT 1 FROM runs r WHERE r.conversation_id = b.conversation_id
        AND r.branch_id = b.id AND r.execution_kind = 'root' AND r.triggering_message_id = fork.id) AS is_retry
    FROM conversation_branches b
    LEFT JOIN messages fork ON fork.id = b.forked_from_message_id AND fork.conversation_id = b.conversation_id
    LEFT JOIN messages first ON first.id = (
      SELECT id FROM messages WHERE conversation_id = b.conversation_id AND branch_id = b.id
        AND role <> 'tool' AND ${publicMessage} ORDER BY created_at, id LIMIT 1
    )
    WHERE b.conversation_id = ? ${ids ? 'AND b.id IN (SELECT value FROM json_each(?))' : ''}
    ORDER BY b.created_at, b.id
  `).all(conversationId, ...(ids ? [JSON.stringify(ids)] : [])) as unknown as BranchVersionRow[]
  return rows.map((row) => {
    const branch = toBranch(row)
    if (!row.first_message_id && !row.has_run)
      return { ...branch, navigation: { kind: 'empty' } }
    const forkBranchId = row.fork_branch_id
    if (row.first_role === 'user' && row.first_message_id && !row.is_retry)
      return { ...branch, navigation: { kind: 'input', forkBranchId, inputId: row.first_message_id, originalInputId: row.original_input_id } }
    return { ...branch, navigation: { kind: 'reply', forkBranchId } }
  })
}

export function createConversationHistoryStore(database: DatabaseSync): ConversationHistoryStore {
  const findConversation = database.prepare(`
    SELECT active_branch_id, deleted_at FROM conversations WHERE id = ?
  `)
  const findBranch = database.prepare('SELECT * FROM conversation_branches WHERE id = ?')
  const findMessage = database.prepare(`SELECT * FROM messages WHERE id = ? AND ${publicMessage}`)
  const findMessagePosition = database.prepare(`SELECT id, conversation_id, branch_id, created_at, role FROM messages WHERE id = ? AND ${publicMessage}`)
  const insertBranch = database.prepare(`
    INSERT INTO conversation_branches (
      id, conversation_id, parent_branch_id, forked_from_message_id, created_at
    ) VALUES (?, ?, ?, ?, ?)
  `)
  const activateBranch = database.prepare(`
    UPDATE conversations SET active_branch_id = ?, updated_at = ? WHERE id = ?
  `)
  const insertMessage = database.prepare(`
    INSERT INTO messages (
      id, conversation_id, branch_id, run_id, role, content_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `)
  const listAllMessagesForBranch = database.prepare(`
    SELECT * FROM messages
    WHERE conversation_id = ? AND branch_id = ? AND ${publicMessage}
    ORDER BY created_at, id
  `)
  const listNewestMessagesForBranch = database.prepare(`
    SELECT * FROM messages
    WHERE conversation_id = ? AND branch_id = ? AND ${publicMessage}
    ORDER BY created_at DESC, id DESC
    LIMIT ?
  `)
  const listMessagesForBranchBefore = database.prepare(`
    SELECT * FROM messages
    WHERE conversation_id = ? AND branch_id = ? AND ${publicMessage}
      AND (created_at < ? OR (created_at = ? AND id < ?))
    ORDER BY created_at DESC, id DESC
    LIMIT ?
  `)
  const listMessagesForBranchThrough = database.prepare(`
    SELECT * FROM messages
    WHERE conversation_id = ? AND branch_id = ? AND ${publicMessage}
      AND (created_at < ? OR (created_at = ? AND id <= ?))
    ORDER BY created_at DESC, id DESC
    LIMIT ?
  `)
  const findMessageIdForBranchAtOffset = database.prepare(`
    SELECT id FROM messages
    WHERE conversation_id = ? AND branch_id = ? AND ${publicMessage}
    ORDER BY created_at DESC, id DESC
    LIMIT 1 OFFSET ?
  `)
  const findMessageIdForBranchThroughAtOffset = database.prepare(`
    SELECT id FROM messages
    WHERE conversation_id = ? AND branch_id = ? AND ${publicMessage}
      AND (created_at < ? OR (created_at = ? AND id <= ?))
    ORDER BY created_at DESC, id DESC
    LIMIT 1 OFFSET ?
  `)
  const countMessagesForBranch = database.prepare(`
    SELECT COUNT(*) AS count FROM messages
    WHERE conversation_id = ? AND branch_id = ? AND ${publicMessage}
  `)
  const countMessagesForBranchThrough = database.prepare(`
    SELECT COUNT(*) AS count FROM messages
    WHERE conversation_id = ? AND branch_id = ? AND ${publicMessage}
      AND (created_at < ? OR (created_at = ? AND id <= ?))
  `)
  const listBranches = database.prepare(`
    SELECT * FROM conversation_branches
    WHERE conversation_id = ?
    ORDER BY created_at, id
  `)
  const collectBranchMessages = (
    conversationId: string,
    branchId: string,
    visited = new Set<string>(),
  ): MessageRecord[] => {
    if (visited.has(branchId))
      throw new Error('Lexora Buddy conversation branch ancestry is invalid')
    visited.add(branchId)
    const branch = findBranch.get(branchId) as BranchRow | undefined
    if (!branch || branch.conversation_id !== conversationId)
      throw new Error('Lexora Buddy conversation branch was not found')

    let ancestors: MessageRecord[] = []
    if (branch.parent_branch_id) {
      ancestors = collectBranchMessages(conversationId, branch.parent_branch_id, visited)
      const forkIndex = ancestors.findIndex(message => message.id === branch.forked_from_message_id)
      if (forkIndex < 0)
        throw new Error('Lexora Buddy conversation fork point was not found')
      ancestors = ancestors.slice(0, forkIndex + 1)
    }
    const current = (listAllMessagesForBranch.all(
      conversationId,
      branchId,
    ) as unknown as MessageRow[]).map(toMessage)
    return [...ancestors, ...current]
  }
  const collectVisibleBranchSegments = (
    conversationId: string,
    branchId: string,
    visited = new Set<string>(),
  ): VisibleConversationBranchSegment[] => {
    if (visited.has(branchId))
      throw new ConversationHistoryError('branch ancestry is invalid')
    visited.add(branchId)
    const branch = findBranch.get(branchId) as BranchRow | undefined
    if (!branch || branch.conversation_id !== conversationId)
      throw new ConversationHistoryError('branch was not found')
    if (!branch.parent_branch_id)
      return [{ branchId, throughMessage: null }]

    const segments = collectVisibleBranchSegments(
      conversationId,
      branch.parent_branch_id,
      visited,
    )
    const forkMessage = findMessagePosition.get(branch.forked_from_message_id) as MessagePositionRow | undefined
    const segmentIndex = visibleSegmentIndex(segments, conversationId, forkMessage)
    if (!forkMessage || segmentIndex < 0)
      throw new ConversationHistoryError('fork point was not found')
    return [
      ...segments.slice(0, segmentIndex),
      { branchId: forkMessage.branch_id, throughMessage: { createdAt: forkMessage.created_at, id: forkMessage.id } },
      { branchId, throughMessage: null },
    ]
  }

  function findVisibleMessageRole(conversationId: string, branchId: string, messageId: string) {
    const segments = collectVisibleBranchSegments(conversationId, branchId)
    const position = findMessagePosition.get(messageId) as MessagePositionRow | undefined
    return position && visibleSegmentIndex(segments, conversationId, position) >= 0 ? position.role : null
  }

  function neighbours(conversationId: string, segments: VisibleConversationBranchSegment[], start: number, anchor: MessagePositionRow, direction: 'before' | 'after', limit: number) {
    const result: MessageRecord[] = []
    const forward = direction === 'after'
    const order = forward ? 'ASC' : 'DESC'
    for (let i = start; i >= 0 && i < segments.length && result.length < limit; i += forward ? 1 : -1) {
      const segment = segments[i]!
      const through = forward || i !== start ? segment.throughMessage : null
      const query = database.prepare(`
        SELECT * FROM messages
        WHERE conversation_id = ? AND branch_id = ? AND role <> 'tool' AND ${publicMessage}
          ${i === start ? `AND (created_at, id) ${forward ? '>' : '<'} (?, ?)` : ''}
          ${through ? 'AND (created_at, id) <= (?, ?)' : ''}
        ORDER BY created_at ${order}, id ${order} LIMIT ?
      `)
      const rows = query.all(conversationId, segment.branchId, ...(i === start ? [anchor.created_at, anchor.id] : []), ...(through ? [through.createdAt, through.id] : []), limit - result.length) as unknown as MessageRow[]
      result.push(...rows.map(toMessage))
    }
    return forward ? result : result.reverse()
  }

  return {
    activateBranch(input) {
      const conversation = findConversation.get(input.conversationId) as
        | ConversationStateRow
        | undefined
      const branch = findBranch.get(input.branchId) as BranchRow | undefined
      if (
        !conversation
        || conversation.deleted_at !== null
        || !branch
        || branch.conversation_id !== input.conversationId
      ) {
        throw new ConversationHistoryError('branch is not activatable')
      }
      if (conversation.active_branch_id === input.branchId)
        return
      activateBranch.run(input.branchId, input.updatedAt, input.conversationId)
    },
    insertRootBranch(input) {
      insertBranch.run(input.branchId, input.conversationId, null, null, input.createdAt)
      activateBranch.run(input.branchId, input.createdAt, input.conversationId)
    },
    lineage: {
      listVisibleSegments: collectVisibleBranchSegments,
    },
    repository: {
      forkBranch(input) {
        return withTransaction(database, () => {
          const segments = collectVisibleBranchSegments(input.conversationId, input.sourceBranchId)
          const forkedFromMessageId = findStableConversationForkPoint(database, input.conversationId, segments, publicMessage, input.createdAt)
          const parentBranchId = forkedFromMessageId ? input.sourceBranchId : null
          insertBranch.run(input.id, input.conversationId, parentBranchId, forkedFromMessageId, input.createdAt)
          return { id: input.id, conversationId: input.conversationId, createdAt: input.createdAt, parentBranchId, forkedFromMessageId }
        })
      },
      createBranch(input) {
        return withTransaction(database, () => {
          if ((input.parentBranchId === null) !== (input.forkedFromMessageId === null))
            throw new Error('Lexora Buddy conversation fork binding is invalid')
          if (input.parentBranchId && input.forkedFromMessageId) {
            const parent = findBranch.get(input.parentBranchId) as BranchRow | undefined
            if (
              !parent
              || parent.conversation_id !== input.conversationId
              || !findVisibleMessageRole(input.conversationId, input.parentBranchId, input.forkedFromMessageId)
            ) {
              throw new Error('Lexora Buddy conversation fork binding is invalid')
            }
          }
          insertBranch.run(
            input.id,
            input.conversationId,
            input.parentBranchId,
            input.forkedFromMessageId,
            input.createdAt,
          )
          if (input.activate)
            activateBranch.run(input.id, input.createdAt, input.conversationId)
          return toBranch(requireRow<BranchRow>(findBranch.get(input.id), input.id))
        })
      },
      createMessage(input) {
        return withTransaction(database, () => {
          insertMessage.run(input.id, input.conversationId, input.branchId, input.runId, input.role, JSON.stringify(input.content), input.createdAt)
          return toMessage(requireRow<MessageRow>(findMessage.get(input.id), input.id))
        })
      },
      findMessageById(id, scope) {
        if (scope) {
          const segments = collectVisibleBranchSegments(scope.conversationId, scope.branchId)
          const position = findMessagePosition.get(id) as MessagePositionRow | undefined
          if (visibleSegmentIndex(segments, scope.conversationId, position) < 0)
            return null
        }
        const row = findMessage.get(id) as MessageRow | undefined
        return row ? toMessage(row) : null
      },
      findVisibleMessageRole,
      findMessageWindow(conversationId, branchId, messageId, limits) {
        const segments = collectVisibleBranchSegments(conversationId, branchId)
        const position = findMessagePosition.get(messageId) as MessagePositionRow | undefined
        const index = visibleSegmentIndex(segments, conversationId, position)
        if (!position || index < 0 || position.role === 'tool')
          return null
        const row = findMessage.get(messageId) as MessageRow | undefined
        if (!row)
          return null
        return {
          message: toMessage(row),
          before: neighbours(conversationId, segments, index, position, 'before', limits.before),
          after: neighbours(conversationId, segments, index, position, 'after', limits.after),
        }
      },
      findMessageIdAtOffset(conversationId, branchId, offset) {
        if (!Number.isSafeInteger(offset) || offset < 0)
          throw new ConversationHistoryError('message offset is invalid')
        let remaining = offset
        for (const segment of collectVisibleBranchSegments(conversationId, branchId).toReversed()) {
          const parameters = segment.throughMessage
            ? [conversationId, segment.branchId, segment.throughMessage.createdAt, segment.throughMessage.createdAt, segment.throughMessage.id]
            : [conversationId, segment.branchId]
          const find = segment.throughMessage ? findMessageIdForBranchThroughAtOffset : findMessageIdForBranchAtOffset
          const row = find.get(...parameters, remaining) as { id: string } | undefined
          if (row)
            return row.id
          const count = segment.throughMessage ? countMessagesForBranchThrough : countMessagesForBranch
          remaining -= (count.get(...parameters) as { count: number }).count
        }
        return null
      },
      listVisibleRootIds(conversationId, branchId, rootRunIds) {
        const roots = database.prepare(`
          SELECT r.id FROM runs r
          WHERE r.conversation_id = :conversation AND r.execution_kind = 'root'
            AND (:filter IS NULL OR r.id IN (SELECT value FROM json_each(:filter)) OR r.status IN ('queued','running'))
            AND ${visibleTimelineRun}
          ORDER BY r.started_at, r.id
        `)
        return roots.all({
          conversation: conversationId,
          branch: branchId,
          segments: JSON.stringify(collectVisibleBranchSegments(conversationId, branchId)),
          filter: rootRunIds ? JSON.stringify(rootRunIds) : null,
        }).map(row => String(row.id))
      },
      listVisibleTreeRunIds(conversationId, branchId) {
        const members = database.prepare(`
          SELECT member.id FROM runs r
          JOIN runs member ON member.root_run_id = r.id AND member.conversation_id = r.conversation_id
          WHERE r.conversation_id = :conversation AND r.execution_kind IN ('root', 'maintenance')
            AND ${visibleTimelineRun}
          ORDER BY r.started_at, r.id, member.rowid
        `)
        return members.all({
          conversation: conversationId,
          branch: branchId,
          segments: JSON.stringify(collectVisibleBranchSegments(conversationId, branchId)),
        }).map(row => String(row.id))
      },
      hasBranch(conversationId, branchId) {
        return findBranch.get(branchId)?.conversation_id === conversationId
      },
      listResourceMessages(conversationId, branchId) {
        const segments = collectVisibleBranchSegments(conversationId, branchId)
        const rows = database.prepare(`
          WITH inputs AS (
            SELECT messages.rowid AS position,
              row_number() OVER (ORDER BY segment.key, messages.created_at, messages.id) AS message_number
            FROM json_each(:segments) segment CROSS JOIN messages ON ${withinSegment}
            WHERE messages.conversation_id = :conversation AND messages.role = 'user' AND ${publicMessage}
          )
          SELECT messages.*, inputs.message_number FROM inputs JOIN messages ON messages.rowid = inputs.position
          WHERE EXISTS (SELECT 1 FROM attachments WHERE message_id = messages.id)
            OR json_array_length(messages.content_json, '$.resourceSnapshots') > 0
          ORDER BY inputs.message_number
        `).all({ conversation: conversationId, segments: JSON.stringify(segments) }) as unknown as Array<MessageRow & { message_number: number }>
        return rows.map(row => ({ ...toMessage(row), messageNumber: row.message_number }))
      },
      listBranchMessages(conversationId, branchId) {
        return collectBranchMessages(conversationId, branchId)
      },
      listBranches(conversationId, options) {
        if (options?.navigation)
          return listBranchVersions(database, conversationId)
        return (listBranches.all(conversationId) as unknown as BranchRow[]).map(toBranch)
      },
      listMessagePage,
      listMessages(conversationId, branchId, limit = 500) {
        return listMessagePage(conversationId, branchId, { limit }).items
      },
    },
  }

  function listMessagePage(conversationId: string, branchId: string, options: ListMessagePageOptions): MessagePageRecord {
    if (options.limit <= 0)
      return { items: [], nextBeforeMessageId: null }
    const segments = collectVisibleBranchSegments(conversationId, branchId)
    const boundary = options.beforeMessageId
      ? findMessagePosition.get(options.beforeMessageId) as MessagePositionRow | undefined
      : undefined
    const segmentIndex = options.beforeMessageId
      ? visibleSegmentIndex(segments, conversationId, boundary)
      : segments.length - 1
    if (segmentIndex < 0)
      throw new ConversationHistoryError('message cursor is invalid')
    const descending: MessageRow[] = []
    for (
      let index = segmentIndex;
      index >= 0 && descending.length <= options.limit;
      index -= 1
    ) {
      const segment = segments[index]!
      const remaining = options.limit + 1 - descending.length
      const rows = boundary && index === segmentIndex
        ? listMessagesForBranchBefore.all(
          conversationId,
          segment.branchId,
          boundary.created_at,
          boundary.created_at,
          boundary.id,
          remaining,
        ) as unknown as MessageRow[]
        : segment.throughMessage
          ? listMessagesForBranchThrough.all(
            conversationId,
            segment.branchId,
            segment.throughMessage.createdAt,
            segment.throughMessage.createdAt,
            segment.throughMessage.id,
            remaining,
          ) as unknown as MessageRow[]
          : listNewestMessagesForBranch.all(
            conversationId,
            segment.branchId,
            remaining,
          ) as unknown as MessageRow[]
      descending.push(...rows)
    }
    const hasMore = descending.length > options.limit
    const items = descending
      .slice(0, options.limit)
      .reverse()
      .map(toMessage)
    return {
      items,
      nextBeforeMessageId: hasMore ? items[0]?.id ?? null : null,
    }
  }
}

class ConversationHistoryError extends Error {
  readonly code = 'VALIDATION_FAILED'

  constructor(reason: string) {
    super(`Lexora Buddy conversation ${reason}`)
    this.name = 'ConversationHistoryError'
  }
}

function requireRow<T>(value: unknown, id: string): T {
  if (!value)
    throw new Error(`Lexora Buddy storage row was not persisted: ${id}`)
  return value as T
}

function toBranch(row: BranchRow): ConversationBranchRecord {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    parentBranchId: row.parent_branch_id,
    forkedFromMessageId: row.forked_from_message_id,
    createdAt: row.created_at,
  }
}

function toMessage(row: MessageRow): MessageRecord {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    branchId: row.branch_id,
    runId: row.run_id,
    role: row.role,
    content: JSON.parse(row.content_json),
    createdAt: row.created_at,
  }
}

function visibleSegmentIndex(
  segments: readonly VisibleConversationBranchSegment[],
  conversationId: string,
  message: MessagePositionRow | undefined,
): number {
  if (!message || message.conversation_id !== conversationId)
    return -1
  return segments.findIndex(({ branchId, throughMessage }) => {
    if (branchId !== message.branch_id)
      return false
    return isWithinMessageBoundary(message.created_at, message.id, throughMessage)
  })
}

export function isWithinMessageBoundary(createdAt: string, id: string, through: VisibleConversationBranchSegment['throughMessage']): boolean {
  if (!through)
    return true
  if (createdAt !== through.createdAt)
    return createdAt < through.createdAt
  return Buffer.from(id).compare(Buffer.from(through.id)) <= 0
}
