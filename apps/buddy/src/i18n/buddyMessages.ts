import type { BuddyLocale } from '@buddy-shared/i18n/buddyLocale'
import enUS from './locales/en-US'
import zhCN from './locales/zh-CN'

export type BuddyI18nKey = keyof typeof zhCN

export { BUDDY_LOCALES, type BuddyLocale, resolveBuddyLocale } from '@buddy-shared/i18n/buddyLocale'

const buddyMessages = {
  'en-US': enUS,
  'zh-CN': zhCN,
} satisfies Record<BuddyLocale, Record<BuddyI18nKey, string>>

export type BuddyTranslate = (
  key: BuddyI18nKey,
  params?: Record<string, string | number>,
) => string

export function translateBuddy(
  locale: BuddyLocale,
  key: BuddyI18nKey,
  params: Record<string, string | number> = {},
) {
  return formatBuddyMessage(buddyMessages[locale][key], params)
}

function formatBuddyMessage(
  template: string,
  params: Record<string, string | number>,
) {
  return template.replace(/\{(\w+)\}/g, (match, key: string) => {
    const value = params[key]
    return value === undefined ? match : String(value)
  })
}
