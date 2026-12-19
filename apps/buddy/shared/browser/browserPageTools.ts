import type { DesktopBrowserPageIdentity } from './browserDesktopApi'

export type BrowserPageCommand = 'address' | 'find' | 'find-next' | 'find-previous' | 'close-find' | 'reload'
export type BrowserPageShortcut = DesktopBrowserPageIdentity & { command: BrowserPageCommand }
export interface BrowserFindResult { active: number, matches: number }
export type BrowserFindInput = DesktopBrowserPageIdentity & { documentVersion: number } & (
  | { action: 'open' | 'clear' | 'close' | 'dismiss' }
  | { action: 'search' | 'next' | 'previous', text: string }
)

export function browserPageCommand(key: string, modifiers: {
  control: boolean
  meta: boolean
  alt: boolean
  shift: boolean
  isComposing: boolean
}, finding: boolean): BrowserPageCommand | undefined {
  const { control, meta, alt, shift, isComposing } = modifiers
  if (isComposing || alt || (control && meta))
    return
  if (control || meta) {
    if (finding && key.toLowerCase() === 'g')
      return shift ? 'find-previous' : 'find-next'
    if (!shift) {
      switch (key.toLowerCase()) {
        case 'f': return 'find'
        case 'l': return 'address'
        case 'r': return 'reload'
      }
    }
    return
  }
  if (finding && key === 'F3')
    return shift ? 'find-previous' : 'find-next'
  if (!shift && key === 'F5')
    return 'reload'
  if (!shift && finding && key === 'Escape')
    return 'close-find'
}
