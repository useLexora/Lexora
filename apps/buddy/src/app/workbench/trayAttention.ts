import type { LocalTaskMarkState } from '@buddy-shared/conversation/taskMarkApi'
import type { TaskActivity } from '@/modules/tasks/contracts'

export interface TrayAttention {
  count: number
  mention: boolean
}

function isPendingTaskActivity(activity: TaskActivity | undefined): boolean {
  return activity === 'awaiting_approval' || activity === 'awaiting_answer'
}

function countPendingTasks(activities: ReadonlyMap<string, TaskActivity>): number {
  let count = 0
  for (const activity of activities.values()) {
    if (isPendingTaskActivity(activity))
      count++
  }
  return count
}

/**
 * Tray input: pending approvals/answers use the @ icon, unread root results use the orange dot icon.
 * Notification-center unread items are intentionally excluded.
 */
export function resolveTrayAttention(
  activities: ReadonlyMap<string, TaskActivity>,
  markStates: ReadonlyMap<string, LocalTaskMarkState>,
): TrayAttention {
  const pending = countPendingTasks(activities)
  const unreadResults = [...markStates.values()].filter(state =>
    state.unread && (state.resultStatus === 'completed' || state.resultStatus === 'failed'),
  ).length
  return { count: pending + unreadResults, mention: pending > 0 }
}