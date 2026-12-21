import type { BuddyRunProgress } from '@buddy-shared/runs/runProgress'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { translateBuddy } from '@/i18n/buddyI18n'

export type ChatToolInputPhase = Extract<BuddyRunProgress['phase'], 'tool_input_generating' | 'tool_input_ready'>

export function isChatToolInputPhase(phase: string): phase is ChatToolInputPhase {
  return phase === 'tool_input_generating' || phase === 'tool_input_ready'
}

export function chatToolInputOperation(toolName: string, language: BuddyLocale): string {
  if (toolName === 'write')
    return translateBuddy(language, 'desktop.chat.processToolWrite')
  if (toolName === 'edit')
    return translateBuddy(language, 'desktop.chat.processToolEdit')
  if (toolName === 'codemode')
    return translateBuddy(language, 'desktop.chat.processToolScript')
  return toolName
}

export function chatToolInputStatus(phase: ChatToolInputPhase, chars: number | undefined, language: BuddyLocale): string {
  const label = translateBuddy(language, phase === 'tool_input_generating' ? 'desktop.chat.progressGeneratingInput' : 'desktop.chat.progressInputReady')
  return chars === undefined ? label : `${label} · ${translateBuddy(language, 'desktop.chat.progressInputChars', { count: chars.toLocaleString(language) })}`
}
