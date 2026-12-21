import type { DatabaseSync } from 'node:sqlite'
import type { ChatQueueService } from '../chat/ChatQueueService'
import type { ComposerDraftService } from '../chat/ComposerDraftService'
import type { TurnRequestService } from '../chat/TurnRequestService'
import type { ConversationArchiveService } from '../conversations/ConversationArchiveService'
import type { ConversationLifecycleService } from '../conversations/ConversationLifecycleService'
import type { ConversationMetadataService } from '../conversations/ConversationMetadataService'
import type { TaskMarkService } from '../conversations/TaskMarkService'
import type { RunEventLogPort } from '../events/RunEventPorts'
import type { UserQuestionService } from '../questions/UserQuestionService'
import type { RunLifecycleService } from '../runs/RunLifecycleService'
import type { SpaceService } from '../spaces/SpaceService'
import type { ProductQueries } from './ProductQueries'
import { productAttentionSchema } from '../../../shared/productProtocol/attention'
import { ProductProtocolError } from '../../../shared/productProtocol/errors'
import { PRODUCT_LIMITS } from '../../../shared/productProtocol/limits'
import { encodeProductRevision } from '../../../shared/productProtocol/scalars'
import { formatProductTopic, parseProductTopic, PRODUCT_TOPIC_SCHEMAS } from '../../../shared/productProtocol/topics'
import { productWorkbenchOverviewSchema } from '../../../shared/productProtocol/workbench'
import { USER_ACTIVITY_MAILBOX_SQL } from '../storage/conversationActivity'
import { createConversationRepository } from '../storage/conversationRepository'
import { ProductMobileSubscriptions } from './ProductMobileSubscriptions'
import { ProductSyncPublisher } from './ProductSyncPublisher'
import { projectProductTurnChange } from './projectProductTurnChange'

export function createProductSynchronization(options: {
  database: DatabaseSync
  queries: ProductQueries
  drafts: Pick<ComposerDraftService, 'onDidCommit'>
  metadata: Pick<ConversationMetadataService, 'onDidCommit'>
  lifecycle: Pick<ConversationLifecycleService, 'onDidCommit'>
  reconciliations?: Pick<RunLifecycleService, 'onDidReconcile'>
  spaces?: Pick<SpaceService, 'onDidCommit'>
  turns?: Pick<TurnRequestService, 'onDidCommit'>
  archive?: Pick<ConversationArchiveService, 'onDidChange'>
  marks?: Pick<TaskMarkService, 'onDidCommit'>
  questions?: Pick<UserQuestionService, 'onDidCommit'>
  events: Pick<RunEventLogPort, 'onDidCommit'>
  queue?: Pick<ChatQueueService, 'onDidChange'>
}) {
  const publisher = new ProductSyncPublisher()
  const { queries, database } = options
  const mobile = new ProductMobileSubscriptions(queries, publisher)
  const dynamic = new Map<string, () => void>()
  function register(name: string) {
    const topic = parseProductTopic(name)
    const schemas = PRODUCT_TOPIC_SCHEMAS[topic.kind]
    const resumeBudget = topic.kind === 'conversationTurns' ? { items: 32, bytes: 64 * 1024 } : undefined
    const freshSnapshotOnSubscribe = topic.kind === 'workbenchOverview' || topic.kind === 'taskAttention'
    const beforeSubscribe = freshSnapshotOnSubscribe ? () => mobile.flush() : undefined
    const unregister = publisher.register(name, { ...schemas, resumeBudget, freshSnapshotOnSubscribe, beforeSubscribe, openSnapshot: () => {
      const first = publisher.subscriptionCount(name) === 0
      const reader = queries.openSnapshot(name, first && topic.kind === 'taskAttention' ? (snapshot, now) => mobile.startAttention(snapshot, now) : undefined)
      return { close: reader.close, read: (cursor) => {
        const page = reader.read(cursor)
        if (first && topic.kind === 'workbenchOverview')
          mobile.startOverview(name, topic.spaceId, productWorkbenchOverviewSchema.parse(page.items[0]))
        if (first && topic.kind === 'taskAttention') {
          const items = page.items.map(item => productAttentionSchema.parse(item))
          mobile.seedResults(items)
          return { ...page, items }
        }
        return { ...page, items: page.items.map(item => schemas.item.parse(item)) }
      } }
    }, readSnapshot: () => {
      const page = queries.snapshot(name)
      return { ...page, items: page.items.map(item => schemas.item.parse(item)) }
    } })
    return () => {
      unregister()
      mobile.forgetOverview(name)
    }
  }
  for (const name of ['taskIndex', 'draftIndex', 'approvalInbox', 'serviceState', 'taskAttention']) register(name)
  function authorizeTopic(name: string) {
    let topic
    try {
      topic = parseProductTopic(name)
    }
    catch { throw new ProductProtocolError('NOT_AUTHORIZED') }
    queries.assertTopic(topic)
    if (publisher.hasTopic(name))
      return
    if (dynamic.size >= PRODUCT_LIMITS.dynamicTopics) {
      const idle = [...dynamic].find(([key]) => publisher.subscriptionCount(key) === 0)
      if (!idle)
        throw new ProductProtocolError('SYNC_INVALID')
      idle[1]()
      dynamic.delete(idle[0])
    }
    dynamic.set(name, register(name))
  }
  const publish = (name: string, changes: () => unknown[]) => {
    if (!publisher.hasTopic(name))
      return
    publisher.publishCommitted(name, () => {
      const schema = PRODUCT_TOPIC_SCHEMAS[parseProductTopic(name).kind].change
      return changes().map(change => schema.parse(change))
    })
  }
  const branchTopics = (conversationId: string, branchId: string) => (['conversation', 'conversationWindow'] as const).map(kind => formatProductTopic({ kind, conversationId, branchId }))
  const turnTopic = (conversationId: string, branchId: string) => formatProductTopic({ kind: 'conversationTurns', conversationId, branchId })
  const publishConversation = (conversationId: string, branchId: string, changes: () => unknown[]) => {
    for (const name of branchTopics(conversationId, branchId)) publish(name, changes)
  }
  const conversationTopics = (conversationId: string) => [...dynamic.keys()].filter((name) => {
    const topic = parseProductTopic(name)
    return (topic.kind === 'conversation' || topic.kind === 'conversationWindow' || topic.kind === 'conversationTurns') && topic.conversationId === conversationId
  })
  const publishTask = (id: string, includeTurnMetadata = true) => {
    publish('taskIndex', () => {
      const value = queries.task(id, true)
      return [value ? { kind: 'upsert', value } : { kind: 'remove', id }]
    })
    for (const name of conversationTopics(id)) {
      if (!includeTurnMetadata && parseProductTopic(name).kind === 'conversationTurns')
        continue
      publish(name, () => {
        const value = queries.task(id)
        return [value ? { kind: 'upsert', item: { entity: 'task', value } } : { kind: 'remove', entity: 'task', id }]
      })
    }
  }
  const publishVisibility = (conversationId: string) => {
    mobile.changed(conversationId)
    publishTask(conversationId)
    for (const name of conversationTopics(conversationId)) publisher.invalidate(name)
    for (const name of dynamic.keys()) {
      const topic = parseProductTopic(name)
      if (topic.kind === 'questions' && topic.conversationId === conversationId)
        publisher.invalidate(name)
    }
    publisher.invalidate('approvalInbox')
  }
  const subscriptions = [
    options.drafts.onDidCommit(({ draftId }) => {
      const changes = () => {
        const value = queries.draft(draftId)
        return [value ? { kind: 'upsert', value } : { kind: 'remove', id: draftId }]
      }
      publish('draftIndex', changes)
      publish(formatProductTopic({ kind: 'draft', draftId }), changes)
    }),
    options.metadata.onDidCommit(({ conversation, kind }) => {
      publishTask(conversation.id)
      if (kind === 'space' || kind === 'title')
        mobile.changed(conversation.id, kind === 'space')
    }),
    options.lifecycle.onDidCommit(({ conversationId }) => publishVisibility(conversationId)),
    options.events.onDidCommit((committed) => {
      const { runId, type, sequence, payload, createdAt } = committed
      const row = database.prepare('SELECT conversation_id, branch_id, execution_kind FROM runs WHERE id = ?').get(runId)
      if (!row)
        return
      const conversationId = String(row.conversation_id)
      const branchId = String(row.branch_id)
      if (type === 'run.queued')
        mobile.changed(null)
      if (type.startsWith('approval.') || ['run.completed', 'run.failed', 'run.cancelled'].includes(type))
        mobile.changed(conversationId)
      else if (type === 'message.completed')
        mobile.changed(conversationId, false)
      const userInput = type === 'execution.mailbox.sent' && database.prepare(`SELECT 1 FROM execution_mailbox_sources activity_mailbox
        WHERE activity_mailbox.source_run_id = ? AND activity_mailbox.source_sequence = ? AND ${USER_ACTIVITY_MAILBOX_SQL}`).get(runId, sequence)
      if (userInput || ['run.queued', 'run.started', 'run.completed', 'run.failed', 'run.cancelled', 'message.created', 'message.completed', 'message.block.completed', 'approval.requested', 'approval.resolved'].includes(type))
        publishTask(conversationId, false)
      publish(turnTopic(conversationId, branchId), () => projectProductTurnChange(queries, database, { conversationId, branchId, executionKind: String(row.execution_kind) }, committed))
      publishConversation(conversationId, branchId, () => {
        const event = queries.views.event(runId, encodeProductRevision(sequence))
        const changes: unknown[] = event ? [{ kind: 'event', event }] : []
        if (type === 'message.started' && payload && typeof payload === 'object' && 'role' in payload && payload.role === 'assistant' && 'messageId' in payload && typeof payload.messageId === 'string') {
          const value = queries.streaming.start(runId, payload.messageId, createdAt)
          if (value)
            changes.push({ kind: 'upsert', item: { entity: 'message', value } })
        }
        if (type.startsWith('run.')) {
          const value = queries.read('runs.get', { runId })
          if (value)
            changes.push({ kind: 'upsert', item: { entity: 'run', value } })
        }
        if (['message.created', 'message.completed', 'message.block.completed', 'run.completed', 'run.failed', 'run.cancelled'].includes(type)) {
          const rows = database.prepare('SELECT id FROM messages WHERE run_id = ? LIMIT ?').all(runId, PRODUCT_LIMITS.subscriptionItems + 1)
          if (rows.length > PRODUCT_LIMITS.subscriptionItems)
            throw new ProductProtocolError('RESYNC_REQUIRED')
          const conversations = createConversationRepository(database)
          for (const row of rows) {
            const message = conversations.findMessageById(String(row.id))
            if (message)
              changes.push({ kind: 'upsert', item: { entity: 'message', value: queries.views.message(message) } })
          }
        }
        if (type.startsWith('approval.')) {
          for (const row of database.prepare('SELECT id FROM approvals WHERE run_id = ? LIMIT ?').all(runId, PRODUCT_LIMITS.subscriptionItems + 1)) {
            const value = queries.views.approval(String(row.id))
            if (value)
              changes.push({ kind: 'upsert', item: { entity: 'approval', value } })
          }
        }
        return changes
      })
      if (type.startsWith('approval.')) {
        publish('approvalInbox', () => database.prepare('SELECT id FROM approvals WHERE run_id = ? LIMIT ?').all(runId, PRODUCT_LIMITS.subscriptionItems + 1).map((row) => {
          const id = String(row.id)
          const value = queries.views.approval(id)
          return value?.status === 'pending' ? { kind: 'upsert', value } : { kind: 'remove', id }
        }))
      }
    }),
  ]
  if (options.reconciliations)
    subscriptions.push(options.reconciliations.onDidReconcile(event => mobile.changed(event.conversationId)))
  if (options.turns) {
    subscriptions.push(options.turns.onDidCommit((event) => {
      if (event.facts.some(fact => fact.kind === 'task.created'))
        mobile.changed(null)
    }))
  }
  if (options.spaces) {
    subscriptions.push(options.spaces.onDidCommit((event) => {
      if (event.facets.includes('availability'))
        mobile.refreshOverviews(event.spaceId)
    }))
  }
  if (options.archive)
    subscriptions.push(options.archive.onDidChange(publishVisibility))
  if (options.questions) {
    subscriptions.push(options.questions.onDidCommit(({ conversationId, branchId, requestId }) => {
      mobile.changed(conversationId)
      publishTask(conversationId)
      publish(formatProductTopic({ kind: 'questions', conversationId, branchId }), () => {
        const value = queries.views.question(requestId)
        return [value ? { kind: 'upsert', value } : { kind: 'remove', id: requestId }]
      })
    }))
  }
  if (options.marks) {
    subscriptions.push(options.marks.onDidCommit((event) => {
      if (event.kind === 'attention') {
        mobile.changed(event.readChanged ? event.conversationId : null)
        publishTask(event.conversationId)
      }
      else if (event.kind === 'deleted') {
        mobile.changed(null)
        event.conversationIds.forEach(id => publishTask(id))
      }
    }))
  }
  if (options.queue) {
    subscriptions.push(options.queue.onDidChange(({ scope, committed }) => {
      publishTask(scope.conversationId, false)
      if (!committed?.queueId) {
        for (const name of [...branchTopics(scope.conversationId, scope.branchId), turnTopic(scope.conversationId, scope.branchId)]) publisher.invalidate(name)
        return
      }
      const changes = () => {
        const value = queries.views.queue(committed.queueId)
        return value && ['waiting', 'paused'].includes(value.state)
          ? [{ kind: 'upsert', item: { entity: 'queue', value } }]
          : [{ kind: 'remove', entity: 'queue', id: committed.queueId }]
      }
      publishConversation(scope.conversationId, scope.branchId, changes)
      publish(turnTopic(scope.conversationId, scope.branchId), () => {
        const result: unknown[] = changes()
        const message = committed.messageId && queries.turnMessage(scope.conversationId, scope.branchId, committed.messageId, committed.runId)
        if (message && message.role === 'user')
          result.push({ kind: 'upsert', item: { entity: 'message', value: message } })
        return result
      })
    }))
  }
  return {
    publisher,
    authorizeTopic,
    stopping: () => publish('serviceState', () => [{ phase: 'stopping' }]),
    dispose() {
      mobile.dispose()
      subscriptions.forEach(subscription => subscription.dispose())
    },
  }
}
