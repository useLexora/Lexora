import type { ContextPanelSource } from '@buddy-shared/context-panel/contextPanel'
import type { TaskResourcePanel } from '../../contracts'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import type { FileLinkMenuAction } from '@/shared/ui/markdown/fileLinkMenu'
import { translateBuddy } from '@/i18n/buddyI18n'
import { isWebLinkUrl } from '@/shared/ui/markdown/fileLinkMenu'

interface WebLinkMenuOptions {
  resources: Pick<TaskResourcePanel, 'openWebLink'>
  conversationId: () => string | null
  language: () => BuddyLocale
  writeClipboardText: (text: string) => Promise<void>
  platform?: () => string
}

export function isMacDesktopPlatform(platform?: string): boolean {
  if (platform)
    return platform === 'darwin' || /mac/i.test(platform)
  if (typeof navigator === 'undefined')
    return false
  return /mac/i.test(navigator.platform || navigator.userAgent)
}

export function createWebLinkMenu(options: WebLinkMenuOptions) {
  return async (href: string, source?: ContextPanelSource): Promise<readonly FileLinkMenuAction[]> => {
    if (!isWebLinkUrl(href))
      return []
    const expectedConversationId = source?.conversationId ?? options.conversationId()
    const locale = options.language()
    const mac = isMacDesktopPlatform(options.platform?.())
    const t = (key: Parameters<typeof translateBuddy>[1]) => translateBuddy(locale, key)
    const current = () => options.conversationId() === expectedConversationId
    const run = (action: () => void | Promise<void>) => async () => {
      if (current())
        await action()
    }
    return [
      {
        key: 'openInNewTab',
        label: t('desktop.webLink.openInNewTab'),
        shortcut: t(mac ? 'desktop.webLink.shortcutNewTabMac' : 'desktop.webLink.shortcutNewTab'),
        disabled: !expectedConversationId,
        run: run(() => options.resources.openWebLink(href, source, 'in-app-new-tab')),
      },
      {
        key: 'openInSystemBrowser',
        label: t('desktop.webLink.openInSystemBrowser'),
        shortcut: t(mac ? 'desktop.webLink.shortcutSystemMac' : 'desktop.webLink.shortcutSystem'),
        run: run(() => options.resources.openWebLink(href, source, 'system')),
      },
      {
        key: 'divider',
        label: '',
        type: 'divider',
      },
      {
        key: 'copyLink',
        label: t('desktop.webLink.copyLink'),
        run: run(() => options.writeClipboardText(href)),
      },
    ]
  }
}
