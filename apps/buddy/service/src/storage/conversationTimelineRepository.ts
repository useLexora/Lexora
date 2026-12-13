import type { DatabaseSync } from 'node:sqlite'
import type { ExtensionActionTimelineItem } from '../../../shared/extensions/extensionActionApi'
import type {
  ConversationBranchLineage,
  MessageRecord,
  MessageRole,
  VisibleConversationBranchSegment,
} from './conversationHistoryRepository'
import type { RunStatus } from './runRecord'
import { Buffer } from 'node:buffer'
import { extensionActionTimelineSchema } from '../../../shared/extensions/extensionActionApi'
import { readConversationOutline } from './readConversationOutline'

export interface ConversationTimelineMessageRecord extends MessageRecord {
  kind: 'message'
  inputRunId?: string
  startedAt?: string
}

export interface ConversationTimelineCompactionRecord {
  kind: 'compaction'
  id: string
  conversationId: string
  branchId: string
  status: RunStatus
  errorCode: string | null
  tokensBefore: number | null
  estimatedTokensAfter: number | null
  createdAt: string
  completedAt: string | null
}

export type ConversationTimelineItemRecord
  = | ConversationTimelineMessageRecord
    | ConversationTimelineCompactionRecord
    | ExtensionActionTimelineItem

export interface ConversationTimelineBoundaryRecord {
  branchId: string
  id: string
  kind: ConversationTimelineItemRecord['kind']
  occurredAt: string
}

export interface ConversationTimelinePageRecord {
  items: ConversationTimelineItemRecord[]
  nextBefore: ConversationTimelineBoundaryRecord | null
  nextFrom?: ConversationTimelineBoundaryRecord
}

export interface ListConversationTimelinePageOptions {
  maxContentBytes?: number
  omitToolMessages?: boolean
  before?: ConversationTimelineBoundaryRecord | null
  anchorMessageId?: string
  from?: ConversationTimelineBoundaryRecord
  limit: number
}

export interface ConversationTimelineRepository {
  listOutline: (conversationId: string, branchId: string) => ReturnType<typeof readConversationOutline>
  listTimelinePage: (
    conversationId: string,
    branchId: string,
    options: ListConversationTimelinePageOptions,
  ) => ConversationTimelinePageRecord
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

interface ConversationTimelineRow {
  kind: ConversationTimelineItemRecord['kind']
  id: string
  conversation_id: string
  branch_id: string
  run_id: string | null
  role: MessageRole | null
  content_json: string | null
  status: RunStatus | null
  error_code: string | null
  completed_at: string | null
  compaction_payload_json: string | null
  occurred_at: string
  sort_rank: number
  action_json?: string | null
}

interface ConversationTimelineRowsPage {
  descending: ConversationTimelineRow[]
  hasMore: boolean
}

const MAX_TIMELINE_PAGE_ITEM_COUNT = 1_000

export function createConversationTimelineRepository(
  database: DatabaseSync,
  branches: ConversationBranchLineage,
): ConversationTimelineRepository {
  const findMessage = database.prepare('SELECT * FROM messages WHERE id = ?')
  const findMessagePresentation = database.prepare(`
    SELECT json_extract(events.payload_json, '$.phase') AS phase,
      json_extract(events.payload_json, '$.stopReason') AS stopReason,
      (
        SELECT started.created_at FROM run_events started
        WHERE started.run_id = publications.run_id
          AND started.event_type = 'message.started'
          AND started.sequence < events.sequence
          AND json_extract(started.payload_json, '$.messageId') = publications.message_id
          AND json_extract(started.payload_json, '$.role') = 'assistant'
        ORDER BY started.sequence
        LIMIT 1
      ) AS startedAt
    FROM conversation_publications publications
    INNER JOIN run_events events ON events.run_id = publications.run_id
      AND events.sequence = publications.source_sequence
    WHERE publications.message_id = ? AND publications.run_id = ?
      AND events.event_type IN ('message.completed', 'message.interrupted')
      AND json_extract(events.payload_json, '$.messageId') = publications.message_id
  `)

  const findInputRuns = database.prepare(`
    SELECT messages.id AS messageId, runs.id AS runId
    FROM chat_queue queue
    INNER JOIN runs ON runs.id = queue.run_id AND runs.conversation_id = queue.conversation_id
      AND runs.branch_id = queue.branch_id AND runs.execution_kind IN ('root', 'actor_child')
    INNER JOIN messages ON messages.id = json_extract(queue.prepared_json, '$.userMessageId')
      AND messages.conversation_id = queue.conversation_id AND messages.branch_id = queue.branch_id
      AND messages.role = 'user'
    WHERE queue.conversation_id = ? AND queue.state = 'sent'
      AND messages.id IN (SELECT value FROM json_each(?))
  `)

  const findCompactionRun = database.prepare(`
    SELECT * FROM runs
    WHERE id = ? AND purpose = 'conversation.compaction'
  `)
  const findAction = database.prepare('SELECT id, conversation_id, branch_id, started_at FROM extension_invocations WHERE id = ? AND branch_id IS NOT NULL')
  const findTriggeringMessageForRun = database.prepare(`
    SELECT messages.* FROM runs
    INNER JOIN runs root ON root.id = CASE
      WHEN runs.execution_kind = 'actor_child' THEN runs.root_run_id
      ELSE runs.id
    END
      AND root.conversation_id = runs.conversation_id
      AND root.branch_id = runs.branch_id
      AND (runs.execution_kind <> 'actor_child' OR root.execution_kind = 'root')
    INNER JOIN messages ON messages.id = root.triggering_message_id
    WHERE runs.id = ?
  `)
  const timelineProjection = `
    SELECT
      'message' AS kind,
      id,
      conversation_id,
      branch_id,
      run_id,
      role,
      content_json,
      NULL AS status,
      NULL AS error_code,
      NULL AS completed_at,
      NULL AS compaction_payload_json,
      created_at AS occurred_at,
      0 AS sort_rank,
      NULL AS action_json
    FROM messages
    WHERE conversation_id = ? AND branch_id = ? AND (? = 0 OR role <> 'tool')
    UNION ALL
    SELECT
      'compaction' AS kind,
      runs.id,
      runs.conversation_id,
      runs.branch_id,
      runs.id AS run_id,
      NULL AS role,
      NULL AS content_json,
      runs.status,
      runs.error_code,
      runs.completed_at,
      (
        SELECT payload_json FROM run_events
        WHERE run_id = runs.id AND event_type = 'context.compaction.completed'
        ORDER BY sequence DESC
        LIMIT 1
      ) AS compaction_payload_json,
      runs.started_at AS occurred_at,
      1 AS sort_rank,
      NULL AS action_json
    FROM runs
    WHERE conversation_id = ? AND branch_id = ?
      AND purpose = 'conversation.compaction'
    UNION ALL
    SELECT
      'extension-action' AS kind,
      id, conversation_id, branch_id,
      NULL AS run_id, NULL AS role, NULL AS content_json,
      NULL AS status, NULL AS error_code, completed_at,
      NULL AS compaction_payload_json, started_at AS occurred_at,
      2 AS sort_rank,
      json_object(
        'kind', 'extension-action', 'id', id, 'conversationId', conversation_id,
        'branchId', branch_id, 'sourceMessageId', source_message_id,
        'extensionId', extension_id, 'extensionName', COALESCE(extension_name, extension_id),
        'actionId', action_id, 'title', COALESCE(action_title, action_id),
        'trigger', trigger, 'status', status, 'message', result_message,
        'createdAt', started_at, 'completedAt', completed_at
      ) AS action_json
    FROM extension_invocations
    WHERE conversation_id = ? AND branch_id = ?
  `
  const listNewestTimelineForBranch = database.prepare(`
    WITH timeline AS (${timelineProjection})
    SELECT * FROM timeline
    ORDER BY occurred_at DESC, sort_rank DESC, id DESC
    LIMIT ?
  `)
  const listTimelineForBranchBefore = database.prepare(`
    WITH timeline AS (${timelineProjection})
    SELECT * FROM timeline
    WHERE occurred_at < ?
      OR (
        occurred_at = ?
        AND (sort_rank < ? OR (sort_rank = ? AND id < ?))
      )
    ORDER BY occurred_at DESC, sort_rank DESC, id DESC
    LIMIT ?
  `)
  const listTimelineForBranchThrough = database.prepare(`
    WITH timeline AS (${timelineProjection})
    SELECT * FROM timeline
    WHERE occurred_at < ?
      OR (
        occurred_at = ?
        AND (sort_rank < ? OR (sort_rank = ? AND id <= ?))
      )
    ORDER BY occurred_at DESC, sort_rank DESC, id DESC
    LIMIT ?
  `)

  const listForward = database.prepare(`
    WITH timeline AS (${timelineProjection})
    SELECT * FROM timeline WHERE (occurred_at,sort_rank,id) >= (?,?,?)
      AND (? IS NULL OR (occurred_at,sort_rank,id) <= (?,0,?))
    ORDER BY occurred_at,sort_rank,id LIMIT ?
  `)

  function forwardPage(conversationId: string, segments: VisibleConversationBranchSegment[], start: ConversationTimelineRow, options: ListConversationTimelinePageOptions) {
    const rows: ConversationTimelineRow[] = []
    let bytes = 0
    for (const segment of segments.slice(segments.findIndex(item => item.branchId === start.branch_id))) {
      const through = segment.throughMessage
      const begin = segment.branchId === start.branch_id ? start : null
      const incoming = listForward.iterate(
        conversationId,
        segment.branchId,
        Number(options.omitToolMessages),
        conversationId,
        segment.branchId,
        conversationId,
        segment.branchId,
        begin?.occurred_at ?? '',
        begin?.sort_rank ?? 0,
        begin?.id ?? '',
        through?.createdAt ?? null,
        through?.createdAt ?? null,
        through?.id ?? null,
        MAX_TIMELINE_PAGE_ITEM_COUNT + 1 - rows.length,
      ) as unknown as Iterable<ConversationTimelineRow>
      for (const row of incoming) {
        bytes += Buffer.byteLength(row.content_json ?? row.action_json ?? row.compaction_payload_json ?? '')
        const continuingAnswer = row.role === 'assistant' && row.run_id !== null
        if ((rows.length >= options.limit && !continuingAnswer)
          || rows.length >= MAX_TIMELINE_PAGE_ITEM_COUNT
          || (rows.length && options.maxContentBytes !== undefined && bytes > options.maxContentBytes)) {
          return { descending: rows.reverse(), hasMore: true, nextFrom: toTimelineBoundary(row) }
        }
        rows.push(row)
      }
    }
    return { descending: rows.reverse(), hasMore: true, nextFrom: undefined }
  }

  const listTimelineRowsPage = (
    conversationId: string,
    segments: VisibleConversationBranchSegment[],
    boundary: ConversationTimelineRow | null,
    limit: number,
    omitToolMessages = false,
    maxContentBytes?: number,
  ): ConversationTimelineRowsPage => {
    const segmentIndex = boundary
      ? segments.findIndex(segment => segment.branchId === boundary.branch_id)
      : segments.length - 1
    let contentBytes = 0
    const descending: ConversationTimelineRow[] = []
    for (let index = segmentIndex; index >= 0 && descending.length <= limit; index -= 1) {
      const segment = segments[index]!
      const remaining = limit + 1 - descending.length
      const common = [
        conversationId,
        segment.branchId,
        Number(omitToolMessages),
        conversationId,
        segment.branchId,
        conversationId,
        segment.branchId,
      ] as const
      const rows = boundary && index === segmentIndex
        ? listTimelineForBranchBefore.iterate(
          ...common,
          boundary.occurred_at,
          boundary.occurred_at,
          boundary.sort_rank,
          boundary.sort_rank,
          boundary.id,
          remaining,
        ) as unknown as Iterable<ConversationTimelineRow>
        : segment.throughMessage
          ? listTimelineForBranchThrough.iterate(
            ...common,
            segment.throughMessage.createdAt,
            segment.throughMessage.createdAt,
            0,
            0,
            segment.throughMessage.id,
            remaining,
          ) as unknown as Iterable<ConversationTimelineRow>
          : listNewestTimelineForBranch.iterate(
            ...common,
            remaining,
          ) as unknown as Iterable<ConversationTimelineRow>
      for (const row of rows) {
        if (maxContentBytes !== undefined) {
          contentBytes += Buffer.byteLength(row.content_json ?? row.action_json ?? row.compaction_payload_json ?? '')
          if (descending.length && contentBytes > maxContentBytes)
            return { descending, hasMore: true }
        }
        descending.push(row)
      }
    }
    return {
      descending: descending.slice(0, limit),
      hasMore: descending.length > limit,
    }
  }

  return {
    listOutline: (conversationId, branchId) => readConversationOutline(database, conversationId, branches.listVisibleSegments(conversationId, branchId)),
    listTimelinePage(conversationId, branchId, options) {
      if (options.limit <= 0)
        return { items: [], nextBefore: null }
      const segments = branches.listVisibleSegments(conversationId, branchId)
      const anchor = options.anchorMessageId ? findMessage.get(options.anchorMessageId) as MessageRow | undefined : null
      const cursor = options.from ?? options.before
      const boundary = cursor
        ? resolveTimelineBoundary(cursor, findMessage, findCompactionRun, findAction)
        : anchor ? toMessageTimelineRow(anchor) : null
      const forward = !!(options.from || options.anchorMessageId)
      if (cursor || forward) {
        const segmentIndex = boundary
          ? segments.findIndex(segment => segment.branchId === boundary.branch_id)
          : -1
        const segment = segmentIndex >= 0 ? segments[segmentIndex] : null
        if (
          !boundary
          || boundary.conversation_id !== conversationId
          || !segment
          || (segment.throughMessage && compareTimelineOrder(
            boundary,
            toMessageTimelineBoundary(segment.throughMessage),
          ) > 0)
        ) {
          throw new ConversationTimelineRepositoryError()
        }
      }
      const next = forward && boundary ? forwardPage(conversationId, segments, boundary, options) : null
      const initialPage = next ?? listTimelineRowsPage(
        conversationId,
        segments,
        boundary,
        options.limit,
        options.omitToolMessages,
        options.maxContentBytes,
      )
      let selected = initialPage.descending.reverse()
      assertTimelinePageExpansionCapacity(selected.length)
      let hasMore = initialPage.hasMore
      const segmentIndexes = new Map(segments.map((segment, index) => [segment.branchId, index]))
      const triggeringMessages = new Map<string, MessageRow>()
      const inputRunIds = new Map<string, string>()
      const inspectedInputs = new Set<string>()
      while (selected[0]) {
        const inputIds = selected.filter(row => row.kind === 'message' && row.role === 'user' && !inspectedInputs.has(row.id)).map(row => row.id)
        if (inputIds.length) {
          for (const id of inputIds)
            inspectedInputs.add(id)
          for (const input of findInputRuns.all(conversationId, JSON.stringify(inputIds)) as { messageId: string, runId: string }[])
            inputRunIds.set(input.messageId, input.runId)
        }
        const triggeringMessage = findEarliestMissingTriggeringMessage(
          selected,
          conversationId,
          segments,
          segmentIndexes,
          triggeringMessages,
          inputRunIds,
          findTriggeringMessageForRun,
        )
        if (!triggeringMessage)
          break
        const olderPage = listTimelineRowsPage(
          conversationId,
          segments,
          selected[0],
          options.limit,
          options.omitToolMessages,
        )
        const olderAscending = olderPage.descending.reverse()
        const triggerIndex = olderAscending.findIndex(row => (
          row.kind === 'message' && row.id === triggeringMessage.id
        ))
        if (triggerIndex >= 0) {
          const extension = olderAscending.slice(triggerIndex)
          assertTimelinePageExpansionCapacity(selected.length + extension.length)
          selected = [...extension, ...selected]
          hasMore = olderPage.hasMore || triggerIndex > 0
          continue
        }
        if (!olderAscending.length || !olderPage.hasMore)
          throw new ConversationTimelineRepositoryError('run binding is invalid')
        assertTimelinePageExpansionCapacity(selected.length + olderAscending.length)
        selected = [...olderAscending, ...selected]
        hasMore = true
      }
      if (next && selected[0]) {
        const prefix = listTimelineRowsPage(conversationId, segments, selected[0], 1, options.omitToolMessages)
        hasMore = prefix.descending.length > 0
      }
      return {
        ...(next?.nextFrom ? { nextFrom: next.nextFrom } : {}),
        items: selected.map((row) => {
          const item = toTimelineItem(row)
          if (item.kind === 'message' && item.role === 'user') {
            const inputRunId = inputRunIds.get(item.id)
            return inputRunId ? { ...item, inputRunId } : item
          }
          if (item.kind !== 'message' || item.role !== 'assistant' || !item.runId)
            return item
          const source = findMessagePresentation.get(item.id, item.runId) as { phase: unknown, stopReason: unknown, startedAt: unknown } | undefined
          const phase = source?.phase ?? (source?.stopReason === 'tool_use' ? 'commentary' : null)
          return {
            ...item,
            ...(typeof source?.startedAt === 'string' ? { startedAt: source.startedAt } : {}),
            ...(item.content && typeof item.content === 'object' && !Array.isArray(item.content)
              && (phase === 'commentary' || phase === 'final_answer')
              ? { content: { ...item.content, phase } }
              : {}),
          }
        }),
        nextBefore: hasMore && selected[0]
          ? toTimelineBoundary(selected[0])
          : null,
      }
    },
  }
}

function assertTimelinePageExpansionCapacity(itemCount: number): void {
  if (itemCount > MAX_TIMELINE_PAGE_ITEM_COUNT)
    throw new ConversationTimelineRepositoryError('turn exceeds timeline page limit')
}

class ConversationTimelineRepositoryError extends Error {
  readonly code = 'VALIDATION_FAILED'

  constructor(reason = 'cursor is invalid') {
    super(`Lexora Buddy conversation timeline ${reason}`)
    this.name = 'ConversationTimelineRepositoryError'
  }
}

function findEarliestMissingTriggeringMessage(
  rows: ConversationTimelineRow[],
  conversationId: string,
  segments: VisibleConversationBranchSegment[],
  segmentIndexes: Map<string, number>,
  triggeringMessages: Map<string, MessageRow>,
  inputRunIds: ReadonlyMap<string, string>,
  findTriggeringMessageForRun: ReturnType<DatabaseSync['prepare']>,
): MessageRow | null {
  const selectedMessageIds = new Set(rows.flatMap(row => (
    row.kind === 'message' ? [row.id] : []
  )))
  let earliest: MessageRow | null = null
  for (const row of rows) {
    if (row.kind !== 'message')
      continue
    const runId = row.run_id ?? inputRunIds.get(row.id)
    if (!runId)
      continue
    let triggeringMessage = triggeringMessages.get(runId)
    if (!triggeringMessage) {
      triggeringMessage = findTriggeringMessageForRun.get(runId) as MessageRow | undefined
      if (!triggeringMessage)
        throw new ConversationTimelineRepositoryError('run binding is invalid')
      triggeringMessages.set(runId, triggeringMessage)
    }
    assertVisibleTriggeringMessage(triggeringMessage, conversationId, segments, segmentIndexes)
    if (selectedMessageIds.has(triggeringMessage.id))
      continue
    if (!earliest || compareVisibleTimelineOrder(
      toMessageTimelineRow(triggeringMessage),
      toMessageTimelineRow(earliest),
      segmentIndexes,
    ) < 0) {
      earliest = triggeringMessage
    }
  }
  if (
    earliest
    && rows[0]
    && compareVisibleTimelineOrder(
      toMessageTimelineRow(earliest),
      rows[0],
      segmentIndexes,
    ) >= 0
  ) {
    throw new ConversationTimelineRepositoryError('run binding is invalid')
  }
  return earliest
}

function assertVisibleTriggeringMessage(
  message: MessageRow,
  conversationId: string,
  segments: VisibleConversationBranchSegment[],
  segmentIndexes: Map<string, number>,
): void {
  const segmentIndex = segmentIndexes.get(message.branch_id)
  const segment = segmentIndex === undefined ? null : segments[segmentIndex]
  if (
    message.conversation_id !== conversationId
    || !segment
    || (segment.throughMessage && compareTimelineOrder(
      toMessageTimelineRow(message),
      toMessageTimelineBoundary(segment.throughMessage),
    ) > 0)
  ) {
    throw new ConversationTimelineRepositoryError('run binding is invalid')
  }
}

function compareVisibleTimelineOrder(
  left: ConversationTimelineRow,
  right: ConversationTimelineRow,
  segmentIndexes: Map<string, number>,
): number {
  return (segmentIndexes.get(left.branch_id) ?? -1) - (segmentIndexes.get(right.branch_id) ?? -1)
    || compareTimelineOrder(left, right)
}

function resolveTimelineBoundary(
  boundary: ConversationTimelineBoundaryRecord,
  findMessage: ReturnType<DatabaseSync['prepare']>,
  findCompactionRun: ReturnType<DatabaseSync['prepare']>,
  findAction: ReturnType<DatabaseSync['prepare']>,
): ConversationTimelineRow | null {
  if (boundary.kind === 'message') {
    const message = findMessage.get(boundary.id) as MessageRow | undefined
    if (
      !message
      || message.branch_id !== boundary.branchId
      || message.created_at !== boundary.occurredAt
    ) {
      return null
    }
    return toMessageTimelineRow(message)
  }
  const run = (boundary.kind === 'extension-action' ? findAction : findCompactionRun).get(boundary.id) as {
    id: string
    conversation_id: string
    branch_id: string
    started_at: string
  } | undefined
  if (
    !run
    || run.branch_id !== boundary.branchId
    || run.started_at !== boundary.occurredAt
  ) {
    return null
  }
  return {
    branch_id: run.branch_id,
    compaction_payload_json: null,
    completed_at: null,
    content_json: null,
    conversation_id: run.conversation_id,
    error_code: null,
    id: run.id,
    kind: boundary.kind,
    occurred_at: run.started_at,
    role: null,
    run_id: run.id,
    sort_rank: boundary.kind === 'extension-action' ? 2 : 1,
    status: null,
  }
}

function toMessageTimelineRow(message: MessageRow): ConversationTimelineRow {
  return {
    branch_id: message.branch_id,
    compaction_payload_json: null,
    completed_at: null,
    content_json: message.content_json,
    conversation_id: message.conversation_id,
    error_code: null,
    id: message.id,
    kind: 'message',
    occurred_at: message.created_at,
    role: message.role,
    run_id: message.run_id,
    sort_rank: 0,
    status: null,
  }
}

function toMessageTimelineBoundary(
  message: NonNullable<VisibleConversationBranchSegment['throughMessage']>,
): Pick<ConversationTimelineRow, 'id' | 'occurred_at' | 'sort_rank'> {
  return {
    id: message.id,
    occurred_at: message.createdAt,
    sort_rank: 0,
  }
}

function compareTimelineOrder(
  left: Pick<ConversationTimelineRow, 'id' | 'occurred_at' | 'sort_rank'>,
  right: Pick<ConversationTimelineRow, 'id' | 'occurred_at' | 'sort_rank'>,
): number {
  return left.occurred_at.localeCompare(right.occurred_at)
    || left.sort_rank - right.sort_rank
    || left.id.localeCompare(right.id)
}

function toTimelineItem(row: ConversationTimelineRow): ConversationTimelineItemRecord {
  if (row.kind === 'extension-action')
    return extensionActionTimelineSchema.parse(JSON.parse(row.action_json!))
  if (row.kind === 'message') {
    if (!row.role || row.content_json === null)
      throw new Error(`Lexora Buddy timeline message is invalid: ${row.id}`)
    return {
      branchId: row.branch_id,
      content: JSON.parse(row.content_json),
      conversationId: row.conversation_id,
      createdAt: row.occurred_at,
      id: row.id,
      kind: 'message',
      role: row.role,
      runId: row.run_id,
    }
  }
  if (!row.status)
    throw new Error(`Lexora Buddy timeline compaction is invalid: ${row.id}`)
  const payload = parseCompactionPayload(row.compaction_payload_json)
  return {
    branchId: row.branch_id,
    completedAt: row.completed_at,
    conversationId: row.conversation_id,
    createdAt: row.occurred_at,
    errorCode: row.error_code,
    estimatedTokensAfter: readNonNegativeInteger(payload?.estimatedTokensAfter),
    id: row.id,
    kind: 'compaction',
    status: row.status,
    tokensBefore: readNonNegativeInteger(payload?.tokensBefore),
  }
}

function toTimelineBoundary(row: ConversationTimelineRow): ConversationTimelineBoundaryRecord {
  return {
    branchId: row.branch_id,
    id: row.id,
    kind: row.kind,
    occurredAt: row.occurred_at,
  }
}

function parseCompactionPayload(value: string | null): Record<string, unknown> | null {
  if (!value)
    return null
  try {
    const parsed: unknown = JSON.parse(value)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null
  }
  catch {
    return null
  }
}

function readNonNegativeInteger(value: unknown): number | null {
  return Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : null
}
