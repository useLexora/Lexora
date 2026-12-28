export const APP_ICON_PRESETS = ['default', 'classic', 'minimal'] as const
export const APP_ICON_SIZE = 512
export const CUSTOM_APP_ICON_LIMIT = 32

export type CustomAppIconId = `custom-${string}`
export type AppIconId = typeof APP_ICON_PRESETS[number] | CustomAppIconId
export type AppIconChange
  = | { action: 'select', id: AppIconId }
    | { action: 'import', images: string[] }
    | { action: 'remove', id: CustomAppIconId }

export function isCustomAppIcon(id: AppIconId): id is CustomAppIconId {
  return id.startsWith('custom-')
}

export interface AppIconSnapshot {
  configured: boolean
  active: AppIconId
  selected: AppIconId
  restartRequired: boolean
  icons: { id: AppIconId, preview: string | null }[]
  warning?: 'load' | 'system' | 'cleanup'
}
