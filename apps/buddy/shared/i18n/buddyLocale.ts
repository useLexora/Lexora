export const BUDDY_LOCALES = ['zh-CN', 'en-US'] as const
export type BuddyLocale = typeof BUDDY_LOCALES[number]

export function resolveBuddyLocale(language: string): BuddyLocale {
  const normalizedLanguage = language.trim().toLowerCase()
  if (normalizedLanguage === 'en' || normalizedLanguage.startsWith('en-'))
    return 'en-US'

  return 'zh-CN'
}
