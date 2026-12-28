import type { DatabaseSync } from 'node:sqlite'
import type { ApplicationDiagnosticReporter } from '../../../shared/diagnostics/applicationDiagnostic'
import type { ServiceHost } from '../../../shared/lifecycle/ServiceHost'
import type { AutomationService } from '../automations/AutomationService'
import type { RunEventObservation } from '../events/RunEventPorts'
import type { ProviderService } from '../providers/ProviderService'
import type { RunLifecycleService } from '../runs/RunLifecycleService'
import type { ProviderRepository } from '../storage/providerRepository'
import type { RunRepository } from '../storage/runRepository'
import { notificationsChanged } from '../../../shared/notifications/notificationApi'
import { TaskAttentionProjection } from '../conversations/TaskAttentionProjection'
import { TaskMarkService } from '../conversations/TaskMarkService'
import { createNotificationAttentionRepository } from '../storage/notificationAttentionRepository'
import { createTaskMarkRepository } from '../storage/taskMarkRepository'
import { AttentionNotificationService } from './AttentionNotificationService'
import { NotificationProjection } from './NotificationProjection'

export async function startAttentionServices(host: ServiceHost, options: {
  database: DatabaseSync
  eventLog: RunEventObservation
  runs: Pick<RunRepository, 'findById'>
  providersRepository: Pick<ProviderRepository, 'models'>
  providerService: Pick<ProviderService, 'onDidCommit'>
  automationService: Pick<AutomationService, 'onDidCommit' | 'listHistory'>
  runLifecycleService: Pick<RunLifecycleService, 'onDidReconcile'>
  notify: (method: string, params: unknown) => void
  record: ApplicationDiagnosticReporter
}) {
  const { runs, providersRepository, automationService, providerService, runLifecycleService, record, notify } = options
  const notificationService = await host.start('runtime.notifications', ({ defer }) => {
    const service = new AttentionNotificationService({
      attention: createNotificationAttentionRepository(options.database),
      listAutomationRuns: () => automationService.listHistory({ limit: 100 }).items.flatMap(
        (occurrence) => {
          if (!occurrence.runId || !occurrence.conversationId)
            return []
          const run = runs.findById(occurrence.runId)
          if (!run?.completedAt || (run.status !== 'completed' && run.status !== 'failed'))
            return []
          return [{
            automationId: occurrence.automationId,
            automationName: occurrence.executionSnapshot.name,
            completedAt: run.completedAt,
            conversationId: occurrence.conversationId,
            errorCode: run.errorCode,
            runId: run.id,
            status: run.status,
          }]
        },
      ),
      listModels: () => providersRepository.models.list(),
    })
    const changed = service.onDidCommit(event => notify(notificationsChanged.method, { revision: event.revision }))
    const diagnostics = service.onDidCommit(event => record({ event: `notifications.${event.reason}`, level: 'info', operationId: event.operationId, revision: event.revision, count: event.changes.length }))
    const projection = new NotificationProjection({ service, providers: providerService, automations: automationService, runs: options.eventLog, runRecords: runs, lifecycle: runLifecycleService, record })
    defer(async () => {
      await projection.dispose()
      service.dispose()
      changed.dispose()
      diagnostics.dispose()
    })
    return service
  })
  const taskMarkRepository = createTaskMarkRepository(options.database, change => notificationService.publishRunSeen(change))
  const taskMarks = await host.start('runtime.task_marks', ({ defer }) => {
    const service = new TaskMarkService(taskMarkRepository, () => record({ event: 'observer.failed', component: 'runtime.task_marks', level: 'warn' }))
    const diagnostics = service.onDidCommit(event => record({
      event: `task.mark.${event.kind}`,
      level: 'info',
      operationId: event.commitId,
      ...('markId' in event ? { markId: event.markId } : {}),
      ...(event.kind === 'attention' ? { conversationId: event.conversationId, revision: event.state.readRevision } : {}),
      ...(event.kind === 'deleted' ? { count: event.conversationIds.length } : {}),
    }))
    defer(() => {
      service.dispose()
      diagnostics.dispose()
    })
    return service
  })
  const taskAttention = await host.start('runtime.task_attention', ({ defer }) => {
    const projection = new TaskAttentionProjection({
      marks: taskMarks,
      eventLog: options.eventLog,
      repository: taskMarkRepository,
      runs,
      onError: () => record({ event: 'task.attention.reconciliation_failed', level: 'warn' }),
    })
    const diagnostics = projection.onDidChange(event => record({ event: 'task.attention.changed', level: 'info', revision: event.revision, count: event.conversationIds.length }))
    defer(() => {
      projection.dispose()
      diagnostics.dispose()
    })
    return projection
  })
  return { notificationService, taskMarks, taskAttention }
}
