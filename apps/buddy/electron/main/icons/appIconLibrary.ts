import type { AppIconId, CustomAppIconId } from '../../shared/desktopAppIcon'
import { z } from 'zod'
import { APP_ICON_PRESETS, CUSTOM_APP_ICON_LIMIT, isCustomAppIcon } from '../../shared/desktopAppIcon'

const preset = z.enum(APP_ICON_PRESETS)
export const customIconId = z.templateLiteral(['custom-', z.uuid()])
const iconId = z.union([preset, customIconId])
const iconList = z.array(customIconId).max(CUSTOM_APP_ICON_LIMIT).refine(ids => new Set(ids).size === ids.length)
const image = z.string().max(2_000_000).regex(/^data:image\/png;base64,[a-z0-9+/]+={0,2}$/i)

export const appIconChange = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('select'), id: iconId }),
  z.strictObject({ action: z.literal('import'), images: z.array(image).min(1).max(CUSTOM_APP_ICON_LIMIT) }),
  z.strictObject({ action: z.literal('remove'), id: customIconId }),
])

export const savedAppIcons = z.strictObject({ id: iconId, custom: iconList })
  .refine(value => !isCustomAppIcon(value.id) || value.custom.includes(value.id))
export type AppIconLibrary = z.infer<typeof savedAppIcons>

export function withoutAppIcon(current: AppIconLibrary, active: AppIconId, removed: CustomAppIconId): AppIconLibrary {
  if (!current.custom.includes(removed))
    throw new Error('MISSING_APP_ICON')
  const custom = current.custom.filter(id => id !== removed)
  const fallback = isCustomAppIcon(active) && !custom.includes(active) ? 'default' : active
  return { id: current.id === removed ? fallback : current.id, custom }
}

export function isAppIconExport(filename: string) {
  const key = /^lexora-buddy-(.+)\.(?:ico|png)$/.exec(filename)?.[1]
  return !!key && key !== 'default' && iconId.safeParse(key).success
}
