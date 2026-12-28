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
}

export function createWebLinkMenu(options: WebLinkMenuOptions) {
  return async (href: string, source?: ContextPanelSource): Promise<readonly FileLinkMenuAction[]> => {
    if (!isWebLinkUrl(href))
      return []
    const expectedConversationId = source?.conversationId ?? options.conversationId()
    const locale = options.language()
    const t = (key: Parameters<typeof translateBuddy>[1]) => translateBuddy(locale, key)
    const run = (action: () => void | Promise<void>) => async () => {
      if (options.conversationId() === expectedConversationId)
        await action()
    }
    return [
      { key: 'open', label: t('desktop.webLink.open'), run: run(() => options.resources.openWebLink(href, source, 'default')) },
      { key: 'copyLink', label: t('desktop.webLink.copyLink'), run: run(() => options.writeClipboardText(href)) },
    ]
  }
}
