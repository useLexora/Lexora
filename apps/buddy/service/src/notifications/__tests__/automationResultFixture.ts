import type { DatabaseSync } from 'node:sqlite'
import { AutomationService } from '../../automations/AutomationService'
import { createAutomationRepositories } from '../../storage/automationRepository'
import { createAutomationRunNotifications } from '../../storage/automationRunNotification'
import { createAutomationTurnRepository } from '../../storage/automationTurnRepository'
import { createNotificationAttentionRepository } from '../../storage/notificationAttentionRepository'
import { createRunRepository } from '../../storage/runRepository'
import { AttentionNotificationService } from '../AttentionNotificationService'

export function seedQueuedAutomationRun(database: DatabaseSync, id: string, ageDays = 0) {
  const time = new Date(Date.now() - ageDays * 86_400_000 - 60_000).toISOString()
  const service = new AutomationService({ clock: { now: () => Temporal.Instant.from(time) }, repositories: createAutomationRepositories(database) })
  const automation = service.create({ requestId: `create-${id}`, draft: { name: id, prompt: 'Test result', executionProfile: 'workspace_write', model: { mode: 'default' }, spaceId: null, timing: { activeFrom: null, activeUntil: null, schedule: { cadence: 'daily', kind: 'calendar', localTime: '12:00' }, timezone: 'UTC' } } })
  service.runNow({ automationId: automation.id, expectedRevision: automation.revision, requestId: `request-${id}` })
  const occurrence = service.leaseQueued({ now: time, leaseExpiresAt: new Date(Date.parse(time) + 10_000).toISOString(), limit: 1, owner: 'test' })[0]!
  createAutomationTurnRepository(database).bind({ boundAt: time, branchId: `branch-${id}`, conversationId: id, contextWindow: 100_000, maxTokens: 8_000, executionContext: null, leaseOwner: 'test', messageId: `message-${id}`, model: 'model', occurrenceId: occurrence.id, provider: 'provider', reasoning: null, runId: `run-${id}`, spaceId: null })
  service.dispose()
  return time
}

export function seedAutomationRun(database: DatabaseSync, id: string, ageDays = 0) {
  const time = seedQueuedAutomationRun(database, id, ageDays)
  createRunRepository(database).reconcileTerminal(`run-${id}`, 'failed', time, 'AUTOMATION_RUN_TIMEOUT')
  return { conversationId: id, resultRunId: `run-${id}`, readRevision: 0 }
}

// The product receipt fixture needs an already-unseen result; direct SQL seeding
// does not publish the runtime's terminal event.
export function seedAutomationResult(database: DatabaseSync, id: string) {
  const input = seedAutomationRun(database, id)
  const notifications = new AttentionNotificationService({
    attention: createNotificationAttentionRepository(database),
    automationRuns: createAutomationRunNotifications(database),
    listModels: () => [],
  })
  notifications.reconcileAutomationRuns([input.resultRunId])
  notifications.dispose()
  return input
}
