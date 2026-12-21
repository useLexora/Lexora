import type { DesktopBrowserApi, DesktopBrowserProfileMode } from '@buddy-electron/shared/desktopApi'
import type { BuddyI18nKey } from '@/i18n/buddyI18n'

export interface BrowserDownloadSession {
  api: Pick<DesktopBrowserApi, 'listDownloads' | 'onDownloadsChanged' | 'downloadAction' | 'clearDownloads' | 'downloadDirectory'>
    & Partial<Pick<DesktopBrowserApi, 'readDownloadAttachment'>>
  sessionId: string
  profileMode?: DesktopBrowserProfileMode
  sourceViewId?: string
}

export type BrowserToolbarBusyAction = 'external' | 'folder' | 'screenshot' | 'zoom'

export type BrowserToolbarMenuActionKey
  = | 'capture-screenshot'
    | 'close-devtools'
    | 'find-in-page'
    | 'new-incognito-tab'
    | 'open-private-url'
    | 'move-to-window'
    | 'open-devtools'
    | 'open-external'
    | 'show-file-in-folder'

export interface BrowserToolbarMenuAction {
  checked?: boolean
  disabled: boolean
  key: BrowserToolbarMenuActionKey
  labelKey: BuddyI18nKey
}

interface BrowserToolbarMenuContext {
  canDetach: boolean
  busyAction: BrowserToolbarBusyAction | null
  devToolsOpen: boolean
  findDisabled?: boolean
  incognito?: boolean
  url: string
}

export function getBrowserToolbarMenuActions(
  context: BrowserToolbarMenuContext,
): BrowserToolbarMenuAction[] {
  const isBusy = context.busyAction !== null
  const hasPage = context.url !== 'about:blank'
  const actions: BrowserToolbarMenuAction[] = [{
    disabled: isBusy,
    key: 'new-incognito-tab',
    labelKey: 'desktop.context.browserNewIncognitoTab',
  }, {
    disabled: isBusy || !hasPage || !!context.incognito,
    key: 'open-external',
    labelKey: 'desktop.context.browserOpenExternal',
  }, {
    disabled: isBusy || !hasPage,
    key: 'capture-screenshot',
    labelKey: 'desktop.context.browserCaptureScreenshot',
  }, {
    disabled: isBusy || !hasPage || !!context.findDisabled,
    key: 'find-in-page',
    labelKey: 'desktop.context.browserFind',
  }, {
    checked: context.devToolsOpen,
    disabled: isBusy || (!hasPage && !context.devToolsOpen),
    key: context.devToolsOpen ? 'close-devtools' : 'open-devtools',
    labelKey: 'desktop.context.browserDevTools',
  }]

  const url = URL.parse(context.url)
  if (!context.incognito && url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password)
    actions.splice(1, 0, { disabled: isBusy, key: 'open-private-url', labelKey: 'desktop.browser.openPrivateUrl' })
  if (context.canDetach) {
    actions.push({ disabled: isBusy, key: 'move-to-window', labelKey: 'desktop.context.browserMoveToWindow' })
  }
  if (context.url.startsWith('file:')) {
    actions.push({
      disabled: isBusy,
      key: 'show-file-in-folder',
      labelKey: 'desktop.context.browserShowFileInFolder',
    })
  }
  return actions
}
