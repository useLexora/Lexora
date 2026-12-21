import type { BuddyRunProgress, BuddyRunRetry } from '@buddy-shared/runs/runProgress'
import type { ChatAgentToolNode, ChatAgentTurn } from './chatAgentTurn'
import type { BuddyI18nKey, BuddyLocale } from '@/i18n/buddyI18n'
import { translateBuddy } from '@/i18n/buddyI18n'
import { getChatToolWaitPhase } from './chatToolDisplay'
import { chatToolInputOperation, chatToolInputStatus, isChatToolInputPhase } from './chatToolInput'

export interface ChatCurrentActivity {
  label: string
  active: boolean
  warning?: boolean
  retry?: BuddyRunRetry
  phaseLabel?: string
}

type ActivityNode = Pick<ChatAgentToolNode, 'kind' | 'status' | 'executionPhase'>
  | { kind: Exclude<ChatAgentTurn['nodes'][number]['kind'], 'tool'>, status?: string }
export type ChatActivityInput = Pick<ChatAgentTurn, 'progress' | 'status'> & { nodes: readonly ActivityNode[] }

export function chatRunProgressLabel(progress: BuddyRunProgress, language: BuddyLocale): string {
  const { phase, toolInput, toolName } = progress
  if (isChatToolInputPhase(phase)) {
    const status = chatToolInputStatus(phase, toolInput?.argumentChars, language)
    return toolInput && toolName ? [chatToolInputOperation(toolName, language), toolInput.target, status].filter(Boolean).join(' · ') : status
  }
  const labels = {
    idle: 'desktop.chat.activity',
    awaiting_approval: 'desktop.chat.progressApproval',
    preparing: toolName ? 'desktop.chat.processToolPreparing' : 'desktop.chat.progressPreparing',
    model_requesting: 'desktop.chat.progressModelRequesting',
    model_streaming: 'desktop.chat.activity',
    model_thinking: 'desktop.chat.processReasoningRunning',
    model_responding: 'desktop.chat.progressModelResponding',
    tool_executing: 'desktop.chat.progressToolExecuting',
  } as const satisfies Record<typeof phase, BuddyI18nKey>
  return translateBuddy(language, labels[phase])
}

export function describeChatCurrentActivity(turn: ChatActivityInput, language: BuddyLocale, now = Date.now(), stopping = false): ChatCurrentActivity | null {
  if (turn.status !== 'queued' && turn.status !== 'running')
    return null
  const t = (key: BuddyI18nKey, params?: Record<string, string | number>) => translateBuddy(language, key, params)
  if (stopping)
    return { label: t('desktop.chat.progressStopping'), active: false }
  if (turn.status === 'queued')
    return { label: t('desktop.chat.progressQueued'), active: false }
  if (turn.nodes.some(node => node.kind === 'tool' && node.status === 'awaiting_approval') || turn.progress?.phase === 'awaiting_approval')
    return { label: t('desktop.chat.progressApproval'), active: false, warning: true }
  const retry = turn.progress?.retry
  if (retry) {
    const seconds = retry.retryAt ? Math.max(0, Math.ceil((Date.parse(retry.retryAt) - now) / 1000)) : 0
    return {
      label: seconds > 0 ? t('desktop.chat.retryWaiting', { seconds }) : t('desktop.chat.retryRequesting'),
      active: retry.retryAt === null,
      warning: true,
      retry,
    }
  }
  if (turn.nodes.some(node => node.kind === 'compaction' && node.status === 'running'))
    return { label: t('desktop.chat.compactionStarted'), active: true }
  if (turn.nodes.some(node => node.kind === 'tool' && node.status === 'running' && !getChatToolWaitPhase(node)))
    return { label: t('desktop.chat.progressToolExecuting'), active: true }
  const progress = turn.progress
  const hasReasoning = turn.nodes.some(node => node.kind === 'reasoning' && node.status === 'running')
  if (hasReasoning && !(progress && isChatToolInputPhase(progress.phase)))
    return { label: t('desktop.chat.processReasoningRunning'), active: true }
  if (turn.nodes.some(node => node.kind === 'tool' && node.status === 'preparing' && !getChatToolWaitPhase(node)))
    return { label: t('desktop.chat.processToolPreparing'), active: true }
  if (turn.nodes.some(node => node.kind === 'tool' && getChatToolWaitPhase(node) === 'resource'))
    return { label: t('desktop.chat.processToolResourceWaiting'), active: false }
  if (turn.nodes.some(node => node.kind === 'tool' && getChatToolWaitPhase(node) === 'queued'))
    return { label: t('desktop.chat.processToolQueued'), active: false }
  return {
    label: progress ? chatRunProgressLabel(progress, language) : t('desktop.chat.activity'),
    active: progress?.phase !== 'tool_input_ready',
    ...(progress?.toolInput && isChatToolInputPhase(progress.phase) ? { phaseLabel: chatToolInputStatus(progress.phase, undefined, language) } : {}),
  }
}
