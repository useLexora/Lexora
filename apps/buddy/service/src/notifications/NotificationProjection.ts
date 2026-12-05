import type { ApplicationDiagnosticReporter } from '../../../shared/diagnostics/applicationDiagnostic'
import type { Event } from '../../../shared/events/Emitter'
import type { EventSubscription } from '../../../shared/events/eventTypes'
import type { AutomationService } from '../automations/AutomationService'
import type { TaskMarkService } from '../conversations/TaskMarkService'
import type { RunEventObservation } from '../events/RunEventPorts'
import type { ProviderService } from '../providers/ProviderService'
import type { RunLifecycleService } from '../runs/RunLifecycleService'
import type { RunRepository } from '../storage/runRepository'
import type { AttentionNotificationService } from './AttentionNotificationService'
import { safeDiagnosticReporter } from '../../../shared/diagnostics/applicationDiagnostic'
import { Emitter } from '../../../shared/events/Emitter'

export class NotificationProjection {
  readonly #subscriptions: EventSubscription[]
  readonly #source: Pick<AttentionNotificationService, 'reconcile'> & Partial<Pick<AttentionNotificationService, 'markAutomationRunSeen'>>
  readonly #record: ApplicationDiagnosticReporter
  readonly #changes = new Emitter<{ readonly status: 'ready' | 'pending' | 'degraded' | 'stopped' }>(() => console.error('NOTIFICATION_PROJECTION_OBSERVER_FAILED'))
  readonly onDidChange: Event<{ readonly status: 'ready' | 'pending' | 'degraded' | 'stopped' }> = this.#changes.event
  readonly #pendingSeenRunIds = new Set<string>()
  #status: 'ready' | 'pending' | 'degraded' | 'stopped' = 'ready'
  #pending: Promise<void> | undefined
  #dirty = false
  #stopping = false

  constructor(options: {
    service: Pick<AttentionNotificationService, 'reconcile'> & Partial<Pick<AttentionNotificationService, 'markAutomationRunSeen'>>
    providers: Pick<ProviderService, 'onDidCommit'>
    automations: Pick<AutomationService, 'onDidCommit'>
    runs: RunEventObservation
    runRecords: Pick<RunRepository, 'findById'>
    lifecycle: Pick<RunLifecycleService, 'onDidReconcile'>
    taskMarks?: Pick<TaskMarkService, 'onDidCommit'>
    record: ApplicationDiagnosticReporter
  }) {
    this.#source = options.service
    this.#record = safeDiagnosticReporter(options.record)
    this.#subscriptions = [
      options.providers.onDidCommit((event) => {
        if (event.models.length)
          this.reconcile()
      }),
      options.automations.onDidCommit((event) => {
        if (event.facts.some(fact => fact.kind === 'occurrence.finished' || fact.kind === 'occurrence.deleted'))
          this.reconcile()
      }),
      options.runs.onDidCommit((event) => {
        if ((event.type === 'run.completed' || event.type === 'run.failed') && options.runRecords.findById(event.runId)?.executionKind === 'root')
          this.reconcile()
      }),
      options.lifecycle.onDidReconcile((event) => {
        if (options.runRecords.findById(event.runId)?.executionKind === 'root')
          this.reconcile()
      }),
      ...(options.taskMarks
        ? [options.taskMarks.onDidCommit((event) => {
            if (!this.#stopping && event.kind === 'attention' && event.readChanged && !event.state.unread && event.state.resultRunId) {
              this.#pendingSeenRunIds.add(event.state.resultRunId)
              this.#schedule()
            }
          })]
        : []),
    ]
    this.reconcile()
  }

  get snapshot() { return Object.freeze({ status: this.#status }) }

  reconcile(): void {
    if (this.#stopping)
      return
    this.#dirty = true
    this.#schedule()
  }

  #schedule(): void {
    if (this.#pending)
      return
    this.#pending = Promise.resolve().then(() => {
      while (this.#dirty || this.#pendingSeenRunIds.size > 0) {
        const shouldReconcile = this.#dirty
        this.#dirty = false
        const seenRunIds = [...this.#pendingSeenRunIds]
        this.#pendingSeenRunIds.clear()
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            if (shouldReconcile)
              this.#source.reconcile()
            for (const runId of seenRunIds)
              this.#source.markAutomationRunSeen?.(runId)
            this.#setStatus('ready')
            break
          }
          catch {
            if (attempt === 2) {
              this.#setStatus('degraded')
              this.#record({ event: 'notifications.projection.degraded', level: 'warn' })
            }
          }
        }
      }
    }).finally(() => {
      this.#pending = undefined
      if (this.#dirty || this.#pendingSeenRunIds.size > 0)
        this.#schedule()
    })
    this.#setStatus('pending')
  }

  async whenIdle(): Promise<void> {
    while (this.#pending) await this.#pending
  }

  async dispose(): Promise<void> {
    this.#stopping = true
    await this.whenIdle()
    for (const subscription of this.#subscriptions) subscription.dispose()
    this.#setStatus('stopped')
    this.#changes.dispose()
  }

  #setStatus(status: 'ready' | 'pending' | 'degraded' | 'stopped'): void {
    if (this.#status === status)
      return
    this.#status = status
    this.#changes.fire(this.snapshot)
  }
}
