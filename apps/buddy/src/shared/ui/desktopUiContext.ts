import type { DesktopChatPreferences } from '@buddy-electron/shared/desktopApi'
import type { ComposerMentionShortcuts } from '@buddy-shared/shortcuts/composerMentionShortcut'
import type { Ref } from 'vue'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { createInjectionState } from '@vueuse/core'

export interface DesktopUiContext {
  appIconUrl?: Readonly<Ref<string | undefined>>
  language: Readonly<Ref<BuddyLocale>>
  isDark: Readonly<Ref<boolean>>
  chat: Readonly<Ref<Readonly<DesktopChatPreferences>>>
  mentionShortcuts?: Readonly<Ref<ComposerMentionShortcuts>>
  platform?: Readonly<Ref<string>>
  appSidebarCollapsed: Readonly<Ref<boolean>>
  userName: Readonly<Ref<string>>
}

const [useProvideDesktopUi, injectDesktopUi] = createInjectionState(
  (context: DesktopUiContext) => context,
)

export { injectDesktopUi as useOptionalDesktopUi, useProvideDesktopUi }

export function useDesktopUi(): DesktopUiContext {
  const context = injectDesktopUi()
  if (!context)
    throw new Error('Desktop UI context is unavailable')
  return context
}
