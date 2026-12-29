import { visibleWebFetchLabel } from '@buddy-shared/runs/runEventPresentation'
import { BUDDY_LOCALES, resolveBuddyLocale, translateBuddy } from '@/i18n/buddyI18n'
import { getChatToolRegistration } from '../modules/tasks/reader'

export function readerWebTool(toolName: string | null, summary: string | undefined, language: string) {
  if (toolName !== 'lexora_web_search' && toolName !== 'lexora_web_fetch')
    return null
  const { label, icon } = getChatToolRegistration({ toolName })
  const target = toolName === 'lexora_web_fetch' ? visibleWebFetchLabel(summary ?? '').trim() : summary?.trim()
  return {
    icon,
    title: translateBuddy(resolveBuddyLocale(language), label),
    target: !target || target === toolName || BUDDY_LOCALES.some(locale => translateBuddy(locale, label) === target) ? '' : target,
  }
}
