import type { BuiltinSettingsCategory } from '@buddy-shared/settings/settingsCatalog'
import type { BuddyI18nKey } from '@/i18n/buddyI18n'
import { aiSearchEntries } from './aiSearchEntries'
import { personalSearchEntries } from './personalSearchEntries'
import { systemSearchEntries } from './systemSearchEntries'

export interface SettingsSearchEntry {
  category: BuiltinSettingsCategory
  target: string
  fallbackTarget?: string
  title: BuddyI18nKey
  description?: BuddyI18nKey
  aliases?: readonly string[]
  options?: readonly BuddyI18nKey[]
}

export const settingsSearchEntries: readonly SettingsSearchEntry[] = [
  ...personalSearchEntries,
  ...aiSearchEntries,
  ...systemSearchEntries,
]
