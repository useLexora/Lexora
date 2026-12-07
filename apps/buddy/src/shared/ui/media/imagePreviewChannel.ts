import type { GlobalThemeOverrides } from 'naive-ui'
import type { BuddyLocale } from '@/i18n/buddyI18n'

export interface ImagePreviewProps {
  language: BuddyLocale
  sources: readonly string[]
  names?: readonly string[]
  clickToInspect?: boolean
  referenceImage?: (index: number) => Promise<boolean>
  referenced?: boolean
}

export interface ImagePreviewSnapshot extends Omit<ImagePreviewProps, 'referenceImage'> {
  current: number
  canReference: boolean
  dark: boolean
  variables: Record<string, string>
  themeOverrides: GlobalThemeOverrides
}

export type ImagePreviewAction = 'reference' | 'copy'
export type ImagePreviewRequest
  = | { type: 'ready' | 'close' }
    | { type: 'select', index: number }
    | { type: 'action', action: ImagePreviewAction, index: number, src: string, id: number }

export type ImagePreviewResponse
  = | { type: 'state', state: ImagePreviewSnapshot }
    | { type: 'result', id: number, ok: boolean }

export function imagePreviewChannel(session: string) {
  return new BroadcastChannel(`lexora:image-preview:${session}`)
}
