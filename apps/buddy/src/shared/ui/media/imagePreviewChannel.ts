import type { OpenedImage } from '@buddy-electron/shared/imagePreview'
import type { ImagePreviewItem } from '@buddy-shared/files/imagePreview'
import type { GlobalThemeOverrides } from 'naive-ui'
import type { BuddyLocale } from '@/i18n/buddyI18n'

export interface ImagePreviewProps {
  language: BuddyLocale
  items: readonly ImagePreviewItem[]
  clickToInspect?: boolean
  referenceImage?: (index: number, readSnapshot: () => Promise<File>) => Promise<boolean>
  referenced?: boolean
}

export interface ImagePreviewView extends Pick<ImagePreviewProps, 'language' | 'clickToInspect' | 'referenced'> {
  current: number
  count: number
  id: string
  name: string
  alt?: string
  image?: Omit<OpenedImage, 'token'>
  remote: boolean
  unavailable: boolean
  canReference: boolean
}

export interface ImagePreviewSnapshot extends ImagePreviewView {
  dark: boolean
  variables: Record<string, string>
  themeOverrides: GlobalThemeOverrides
}

export type ImagePreviewAction = 'reference' | 'copy' | 'save' | 'export'
export type ActionResult = 'success' | 'cancelled' | 'failed'
export type PerformAction = (action: ImagePreviewAction, src: string) => Promise<ActionResult>
export type ImagePreviewRequest
  = | { type: 'ready' | 'close' }
    | { type: 'select', index: number }
    | { type: 'retry', id: string }
    | { type: 'action', action: ImagePreviewAction, src: string, id: number }

export type ImagePreviewResponse
  = | { type: 'state', state: ImagePreviewSnapshot }
    | { type: 'result', id: number, result: ActionResult }

export function imagePreviewChannel(session: string) {
  return new BroadcastChannel(`lexora:image-preview:${session}`)
}
