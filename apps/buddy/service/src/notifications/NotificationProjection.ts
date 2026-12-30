import type { ApplicationDiagnosticReporter } from '../../../shared/diagnostics/applicationDiagnostic'
import type { Event } from '../../../shared/events/Emitter'
import type { EventSubscription } from '../../../shared/events/eventTypes'
import type { AutomationService } from '../automations/AutomationService'
import type { RunEventObservation } from '../events/RunEventPorts'
import type { ProviderService } from '../providers/ProviderService'
import type { RunLifecycleService } from '../runs/RunLifecycleService'
import type { AutomationRunCursor } from '../storage/automationRunNotification'
import type { AttentionNotificationService } from './AttentionNotificationService'
import { setImmediate } from 'node:timers/promises'
import { safeDiagnosticReporter } from '../../../shared/diagnostics/applicationDiagnostic'
import { Emitter } from '../../../shared/events/Emitter'

type ProjectionTarget = Pick<AttentionNotificationService, 'reconcileModels' | 'reconcileAutomationHistory' | 'reconcileAutomationRuns' | 'removeAutomationRun'>
type ProjectionStatus = 'ready' | 'pending' | 'degraded' | 'stopped'

export class NotificationProjection {
  readonly #subscriptions: EventSubscription[]
  readonly #source: ProjectionTarget
  readonly #record: ApplicationDiagnosticReporter
  readonly #changes = new Emitter<{ readonly status: ProjectionStatus }>(() => console.error('NOTIFICATION_PROJECTION_OBSERVER_FAILED'))
  readonly onDidChange: Event<{ readonly status: ProjectionStatus }> = this.#changes.event
  #status: ProjectionStatus = 'ready'
  #pending: Promise<void> | undefined
  #dirty = false
  #stopping = false
  #models = false
  #history = false
  #modelsFailed = false
  #historyFailed = false
  readonly #runs = new Set<string>()
  readonly #deleted = new Set<string>()

  constructor(options: {
    service: ProjectionTarget
    providers: Pick<ProviderService, 'onDidCommit'>
    automations: Pick<AutomationService, 'onDidCommit'>
    runs: RunEventObservation
    lifecycle: Pick<RunLifecycleService, 'onDidReconcile'>
    record: ApplicationDiagnosticReporter
  }) {
    this.#source = options.service
    this.#record = safeDiagnosticReporter(options.record)
    this.#subscriptions = [
      options.providers.onDidCommit((event) => {
        if (!this.#stopping && event.models.length) {
          this.#models = true
          this.#schedule()
        }
      }),
      options.automations.onDidCommit((event) => {
        if (this.#stopping)
          return
        // occurrence.finished also describes skipped/cancelled schedules with no run.
        // Bound results come from the run log or its SQL compensation below.
        for (const fact of event.facts) {
          if (fact.kind === 'occurrence.deleted' && fact.runId) {
            this.#runs.delete(fact.runId)
            this.#deleted.add(fact.runId)
            this.#schedule()
          }
        }
      }),
      options.runs.onDidCommit((event) => {
        if (event.type === 'run.completed' || event.type === 'run.failed')
          this.#queueRun(event.runId)
      }),
      options.lifecycle.onDidReconcile((event) => {
        if (event.status === 'completed' || event.status === 'failed')
          this.#queueRun(event.runId)
      }),
    ]
    this.reconcile()
  }

  get snapshot() { return Object.freeze({ status: this.#status }) }

  reconcile(): void {
    if (this.#stopping)
      return
    this.#models = true
    this.#history = true
    this.#schedule()
  }

  #queueRun(runId: string): void {
    if (this.#stopping || this.#deleted.has(runId))
      return
    this.#runs.add(runId)
    this.#history ||= this.#historyFailed
    this.#schedule()
  }

  #schedule(): void {
    this.#dirty = true
    if (this.#pending)
      return
    this.#pending = Promise.resolve().then(() => this.#drain()).finally(() => {
      this.#pending = undefined
      if (this.#dirty)
        this.#schedule()
    })
    this.#setStatus('pending')
  }

  async #drain(): Promise<void> {
    let cursor: AutomationRunCursor | null = null
    do {
      const history = this.#history
      if (history) {
        this.#history = false
        this.#historyFailed = false
        cursor = null
      }
      // Process live facts between pages; never retain a backlog until history ends.
      if (this.#dirty) {
        this.#dirty = false
        this.#applyFacts()
      }
      if (history || cursor) {
        const success = this.#attempt(() => {
          cursor = this.#source.reconcileAutomationHistory(cursor)
        })
        if (!success) {
          this.#historyFailed = true
          cursor = null
        }
        if (cursor)
          await setImmediate()
      }
    } while (this.#dirty || cursor)
    this.#setStatus(this.#modelsFailed || this.#historyFailed || this.#deleted.size ? 'degraded' : 'ready')
  }

  #applyFacts(): void {
    const runs = [...this.#runs]
    this.#runs.clear()
    const deleted = [...this.#deleted]
    this.#deleted.clear()
    if (this.#models) {
      this.#models = false
      this.#modelsFailed = !this.#attempt(() => this.#source.reconcileModels())
    }
    for (const id of deleted) {
      if (!this.#attempt(() => this.#source.removeAutomationRun(id)))
        this.#deleted.add(id)
    }
    if (runs.length && !this.#attempt(() => this.#source.reconcileAutomationRuns(runs)))
      this.#historyFailed = true
  }

  #attempt(work: () => void): boolean {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        work()
        return true
      }
      catch {
        if (attempt === 2)
          this.#record({ event: 'notifications.projection.degraded', level: 'warn' })
      }
    }
    return false
  }

  async whenIdle(): Promise<void> {
    while (this.#pending) await this.#pending
  }

  async dispose(): Promise<void> {
    this.#stopping = true
    await this.whenIdle()
    for (const subscription of this.#subscriptions) subscription.dispose()
    this.#deleted.clear()
    this.#setStatus('stopped')
    this.#changes.dispose()
  }

  #setStatus(status: ProjectionStatus): void {
    if (this.#status === status)
      return
    this.#status = status
    this.#changes.fire(this.snapshot)
  }
}
