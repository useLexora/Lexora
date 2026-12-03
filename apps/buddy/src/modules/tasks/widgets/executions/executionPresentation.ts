import type { LocalExecution } from '@buddy-shared/executions/executionPresentationApi'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { translateBuddy } from '@/i18n/buddyI18n'
import { chatRunProgressLabel } from '../../model/transcript/chatCurrentActivity'
import { executionLabels } from './executionLabels'

export function executionPriority(execution: LocalExecution): number {
  if (execution.waitingFor === 'user_answer' || execution.questions.some(question => question.open && question.audience === 'user') || execution.waitingFor === 'approval')
    return 0
  if (execution.cleanup === 'degraded' || execution.status === 'failed')
    return 1
  return execution.phase === 'closed' ? 3 : 2
}

export function executionStatus(execution: LocalExecution, language: BuddyLocale, now = Date.now()): string {
  const labels = executionLabels(language)
  if (execution.stopping)
    return labels.stopping
  if (execution.phase === 'closing')
    return labels.closing
  if (['completed', 'failed', 'cancelled'].includes(execution.status))
    return labels[execution.status as 'completed' | 'failed' | 'cancelled']
  if (execution.waitingFor === 'user_answer')
    return labels.waitingAnswer
  if (execution.waitingFor === 'answer')
    return execution.questions.some(question => question.open && question.audience === 'user') ? labels.waitingAnswer : labels.waitingCaller
  if (execution.waitingFor === 'approval')
    return labels.waitingApproval
  if (execution.waitingFor === 'resource')
    return labels.waitingResource
  if (execution.waitingFor === 'children')
    return labels.waitingChildren.replace('{count}', String(execution.activeChildren))
  if (execution.phase !== 'working' || execution.status === 'queued' || !execution.progress)
    return labels[execution.phase === 'closed' ? 'completed' : execution.phase]
  const retry = execution.progress.retry
  if (retry) {
    const seconds = retry.retryAt ? Math.max(0, Math.ceil((Date.parse(retry.retryAt) - now) / 1000)) : 0
    return translateBuddy(language, seconds ? 'desktop.chat.retryWaiting' : 'desktop.chat.retryRequesting', { seconds })
  }
  const action = chatRunProgressLabel(execution.progress, language)
  return execution.progress.phase === 'tool_executing' && execution.progress.toolName ? `${action} · ${execution.progress.toolName}` : action
}

export function executionPhaseLabel(execution: LocalExecution, language: BuddyLocale, now = Date.now()): string {
  const labels = executionLabels(language)
  if (execution.stopping)
    return labels.stopping
  if (execution.phase === 'closing')
    return labels.closing
  if (execution.phase === 'closed')
    return executionStatus(execution, language)
  if (execution.waitingFor)
    return labels.waiting
  if (execution.status === 'running' && execution.phase === 'working' && execution.progress?.retry) {
    const retryAt = execution.progress.retry.retryAt
    return retryAt && Date.parse(retryAt) > now ? labels.retryWaiting : labels.retrying
  }
  if (execution.kind !== 'npc_child' && execution.status === 'running' && execution.phase === 'working' && execution.progress)
    return chatRunProgressLabel(execution.progress, language)
  return labels[execution.phase]
}
