import type { extensionSettingsSchema } from './extensionSettings.ts'
import { z } from 'zod'
import { BUDDY_LOCALES } from '../i18n/buddyLocale.ts'
import { themeIdSchema } from '../theme/themePreferences.ts'
import { extensionSettingIdSchema } from './extensionSettings.ts'

const locale = z.enum(BUDDY_LOCALES)
const text = (limit: number) => z.string().trim().min(1).max(limit)
const metadata = z.object({
  name: text(100).optional(),
  description: text(500).optional(),
  tags: z.array(text(40)).min(1).max(16).optional(),
})
const setting = z.strictObject({
  title: text(100).optional(),
  description: text(500).optional(),
  optionLabels: z.record(z.string().max(200), text(100)).optional(),
})

export const extensionMetadataLocalizationsSchema = z.partialRecord(locale, metadata).optional().catch(undefined)
export const extensionLocalizationsSchema = z.partialRecord(locale, metadata.extend({
  settings: z.record(extensionSettingIdSchema, setting).optional(),
  launcherTitles: z.record(z.string(), text(100)).optional(),
  themeLabels: z.record(themeIdSchema, text(100)).optional(),
}).strict()).optional()
export type ExtensionLocalizations = z.infer<typeof extensionLocalizationsSchema>

interface LocalizedContributions {
  settings: z.infer<typeof extensionSettingsSchema>
  themes: { id: string }[]
  launchers: { id: string }[]
}

export function validateExtensionLocalizations(localizations: ExtensionLocalizations, { settings, themes, launchers }: LocalizedContributions, issue: (message: string) => void) {
  for (const translation of Object.values(localizations ?? {})) {
    if (Object.keys(translation.launcherTitles ?? {}).some(id => !launchers.some(launcher => launcher.id === id)))
      issue('Translated launcher titles must reference declared launchers')
    if (Object.keys(translation.themeLabels ?? {}).some(id => !themes.some(theme => theme.id === id)))
      issue('Translated theme labels must reference declared themes')
    for (const [id, entry] of Object.entries(translation.settings ?? {})) {
      const item = settings.items.find(item => item.id === id)
      if (!item) {
        const module = settings.modules.find(module => module.id === id)
        if (!module && !settings.groups.some(group => group.id === id))
          issue('Setting translations must reference an owned module, group or item')
        if (module && entry.title && entry.title.length > 40)
          issue('Translated setting module titles must not exceed 40 characters')
        if (entry.description !== undefined || entry.optionLabels)
          issue('Setting modules and groups only support translated titles')
      }
      else if (entry.optionLabels && (item.type !== 'select' || Object.keys(entry.optionLabels).some(value => !item.options.some(option => option.value === value)))) {
        issue('Translated option labels must reference declared select values')
      }
    }
  }
}
