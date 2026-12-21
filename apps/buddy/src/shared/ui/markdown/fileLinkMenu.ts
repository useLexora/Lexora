export type WebLinkOpenMode = 'default' | 'in-app-new-tab' | 'system'

export function isWebLinkUrl(href: string): boolean {
  return /^https?:\/\//i.test(href)
}

export interface FileLinkMenuAction {
  key: string
  label: string
  shortcut?: string
  type?: 'divider'
  disabled?: boolean
  children?: readonly FileLinkMenuAction[]
  run?: () => void | Promise<void>
}

export type FileLinkMenuProvider = (href: string) => Promise<readonly FileLinkMenuAction[]>
