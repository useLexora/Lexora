import type { DatabaseSync } from 'node:sqlite'
import type { DeliveryChangeKind, DeliveryService } from '../../../shared/delivery/deliveryApi'
import type { ApplicationDiagnosticReporter } from '../../../shared/diagnostics/applicationDiagnostic'
import type { ServiceHost } from '../../../shared/lifecycle/ServiceHost'
import type { MessageChannelPort } from '../../../shared/messageChannels/messageChannelApi'
import type { AutomationCommit } from '../automations/AutomationEvents'
import type { AutomationService } from '../automations/AutomationService'
import type { AutomationTurnService } from '../automations/AutomationTurnService'
import type { TurnRequestService } from '../chat/TurnRequestService'
import type { ConversationArchiveService } from '../conversations/ConversationArchiveService'
import type { ConversationLifecycleService } from '../conversations/ConversationLifecycleService'
import type { ConversationMetadataService } from '../conversations/ConversationMetadataService'
import type { RunEventObservation } from '../events/RunEventPorts'
import type { RunLifecycleService } from '../runs/RunLifecycleService'
import { saveDeliveryRuleSchema } from '../../../shared/delivery/deliveryApi'
import { safeDiagnosticReporter } from '../../../shared/diagnostics/applicationDiagnostic'
import { isTerminalRunEventType } from '../events/BuddyRunEvent'
import { BuddyServiceError, parse } from '../rpc/runtimeRequest'
import { createDeliveryRepository, DeliveryError } from '../storage/deliveryRepository'
import { installDeliveryCapture } from './captureDelivery'
import { createDeliveryQueue, resolveExact } from './deliveryQueue'

interface DeliveryOptions {
  database: DatabaseSync
  eventLog: Pick<RunEventObservation, 'onDidCommit'>
  automationService: Pick<AutomationService, 'onDidCommit'>
  automationTurns: Pick<AutomationTurnService, 'onDidCommit'>
  runLifecycleService: Pick<RunLifecycleService, 'onDidReconcile'>
  messageChannels: MessageChannelPort
  notifyChanged: (kind: DeliveryChangeKind) => void
  record: ApplicationDiagnosticReporter
}

interface TaskVisibility {
  lifecycle: Pick<ConversationLifecycleService, 'onDidCommit'>
  archive: Pick<ConversationArchiveService, 'onDidChange'>
  metadata: Pick<ConversationMetadataService, 'onDidCommit'>
  turns: Pick<TurnRequestService, 'onDidCommit'>
}

type RuntimeDeliveryService = DeliveryService & { resume: (sources?: TaskVisibility) => void }

export function startDeliveryService(host: ServiceHost, options: DeliveryOptions): Promise<RuntimeDeliveryService> {
  return host.start<RuntimeDeliveryService>('runtime.delivery', ({ defer }) => {
    const { database, messageChannels } = options
    if (!database.prepare(`SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'delivery_rules'`).get())
      return unavailableService()

    const repository = createDeliveryRepository(database)
    const report = safeDiagnosticReporter(options.record)
    const queue = createDeliveryQueue({ database, repository, messageChannels, report, changed: () => changed('records'), refreshCapture })
    let uninstall: (() => void) | undefined
    let unwatch: (() => void) | undefined
    let visibility: TaskVisibility | undefined
    let resumed = false

    function changed(kind: DeliveryChangeKind) {
      try {
        options.notifyChanged(kind)
      }
      catch {
        report({ event: 'delivery.observer_failed', level: 'warn' })
      }
    }

    function automationChanged({ facts }: AutomationCommit) {
      const definitions = facts.flatMap(fact => 'definitionRevision' in fact && fact.kind !== 'definition.created' ? [fact.automationId] : [])
      const removed = facts.some(fact => fact.kind === 'occurrence.deleted')
      if (definitions.length || removed || facts.some(fact => fact.kind === 'occurrence.finished'))
        queue.wake()
      if (facts.some(fact => fact.kind === 'definition.deleted'))
        changed('rules')
      if (removed || repository.hasAutomationRetry(definitions))
        changed('records')
    }

    function terminal({ runId }: { runId: string }) {
      if (repository.consumed(runId))
        changed('rules')
      queue.wake()
    }

    function watch() {
      const listeners = [
        options.eventLog.onDidCommit((event) => {
          if (isTerminalRunEventType(event.type)) {
            terminal(event)
          }
          else if (event.type === 'approval.requested' || event.type === 'approval.resolved') {
            queue.wake()
            if (event.type === 'approval.resolved' && repository.hasApprovalRetry(event.runId))
              changed('records')
          }
        }),
        options.runLifecycleService.onDidReconcile(terminal),
        options.automationService.onDidCommit(automationChanged),
        options.automationTurns.onDidCommit(automationChanged),
      ]
      if (visibility) {
        listeners.push(
          visibility.lifecycle.onDidCommit(({ conversationId }) => queue.visibilityChanged(conversationId)),
          visibility.archive.onDidChange(queue.visibilityChanged),
          visibility.metadata.onDidCommit(({ kind, conversation }) => {
            if (kind === 'branch' || kind === 'branch_created')
              queue.visibilityChanged(conversation.id)
          }),
          visibility.turns.onDidCommit(({ facts, conversationId }) => {
            if (facts.some(fact => fact.kind === 'branch.created' || fact.kind === 'task.branch_activated'))
              queue.visibilityChanged(conversationId)
          }),
        )
      }
      return () => listeners.forEach(listener => listener.dispose())
    }

    function refreshCapture() {
      const enabled = repository.enabled()
      if (enabled) {
        uninstall ??= installDeliveryCapture(database)
      }
      else {
        uninstall?.()
        uninstall = undefined
      }
      // A consumed run cannot generate new jobs, but a formatter may still be
      // waiting. Keep revocation observers until the last queued/active job exits.
      if (resumed && (enabled || queue.hasActive() || repository.hasQueued())) {
        unwatch ??= watch()
      }
      else {
        unwatch?.()
        unwatch = undefined
      }
    }

    defer(async () => {
      unwatch?.()
      await queue.dispose()
      uninstall?.()
    })
    refreshCapture()
    return {
      resume(sources) {
        if (resumed)
          return
        resumed = true
        visibility = sources
        refreshCapture()
        queue.resume()
      },
      listRules: repository.listRules,
      listDeliveries: repository.list,
      async saveRule(input, signal) {
        const request = parse(saveDeliveryRuleSchema, input)
        const permission = signal ? AbortSignal.any([queue.signal, signal]) : queue.signal
        if (request.enabled && await resolveExact(messageChannels, request.targets, permission) !== 'ready')
          throw new DeliveryError('CONNECTOR_UNAVAILABLE')
        permission.throwIfAborted()
        const invalidate = request.ruleId && request.expectedRevision && repository.revocable(request.ruleId, request.expectedRevision)
        const saved = repository.save(request)
        refreshCapture()
        if (request.ruleId)
          queue.wake()
        changed('rules')
        if (invalidate)
          changed('records')
        return saved
      },
      removeRule(input) {
        const invalidate = repository.revocable(input.ruleId, input.expectedRevision)
        const removed = repository.remove(input)
        refreshCapture()
        queue.wake()
        changed('rules')
        if (invalidate)
          changed('records')
        return removed
      },
      retry(input) {
        const queued = repository.retry(input)
        refreshCapture()
        queue.wake()
        changed('records')
        return queued
      },
    }
  })
}

function unavailableService(): RuntimeDeliveryService {
  const reject = (): never => {
    throw new BuddyServiceError('RUNTIME_UNAVAILABLE')
  }
  return {
    resume() {},
    listRules: () => [],
    listDeliveries: () => ({ items: [], nextCursor: null }),
    saveRule: reject,
    removeRule: reject,
    retry: reject,
  }
}
