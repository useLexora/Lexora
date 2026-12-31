import { z } from 'zod'
import { DEFAULT_NETWORK_PERMISSIONS, networkPermissionsSchema } from '../permissions/networkPermissions'
import { browserSourceSchema } from './session'

const DEFAULT_PREFERRED_SOURCE = 'builtin'
export const BROWSER_ZOOM_FACTORS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3] as const
export const browserZoomFactorSchema = z.number().min(0.5).max(3)
export const browserFreezeDelaySchema = z.number().int().min(5).max(3600)
export const screenshotDestinationSchema = z.enum(['file', 'clipboard'])
export type ScreenshotDestination = z.infer<typeof screenshotDestinationSchema>
export const browserPreferencesSchema = z.object({
  linkOpening: z.enum(['in-app', 'system']),
  preferredSource: browserSourceSchema.default(DEFAULT_PREFERRED_SOURCE),
  screenshotDestination: screenshotDestinationSchema,
  downloadDirectory: z.string().max(32768).refine(value => !value.includes('\0')),
  askDownloadLocation: z.boolean(),
  notifyDownloadComplete: z.boolean(),
  defaultZoomFactor: browserZoomFactorSchema,
  freezeBackground: z.boolean(),
  freezeForeground: z.boolean(),
  freezeDelaySeconds: browserFreezeDelaySchema,
  networkPermissions: networkPermissionsSchema.default(DEFAULT_NETWORK_PERMISSIONS),
}).strict()

export const browserPreferencesPatchSchema = browserPreferencesSchema.partial().extend({
  preferredSource: browserSourceSchema.optional(),
  networkPermissions: networkPermissionsSchema.optional(),
})

export type BrowserPreferences = z.infer<typeof browserPreferencesSchema>
export const DEFAULT_BROWSER_PREFERENCES: BrowserPreferences = {
  linkOpening: 'in-app',
  preferredSource: DEFAULT_PREFERRED_SOURCE,
  screenshotDestination: 'file',
  downloadDirectory: '',
  askDownloadLocation: true,
  notifyDownloadComplete: true,
  defaultZoomFactor: 1,
  freezeBackground: true,
  freezeForeground: false,
  freezeDelaySeconds: 60,
  networkPermissions: DEFAULT_NETWORK_PERMISSIONS,
}

export function stepBrowserZoom(current: number, direction: 'in' | 'out'): number {
  return direction === 'in'
    ? BROWSER_ZOOM_FACTORS.find(value => value > current + 0.001) ?? 3
    : BROWSER_ZOOM_FACTORS.findLast(value => value < current - 0.001) ?? 0.5
}
