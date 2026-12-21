import type { MaybeRefOrGetter } from 'vue'
import { useMessage } from 'naive-ui'
import { shallowRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { requireDesktopApi } from '@/platform/desktop/desktopApi'
import { useDesktopTheme } from './useDesktopTheme'

export function useThemePreference(language: MaybeRefOrGetter<string>) {
  const { snapshot } = useDesktopTheme()
  const { t } = useBuddyI18n(language)
  const message = useMessage()
  const pending = shallowRef(false)

  async function update(id: string) {
    if (pending.value || id === snapshot.value.preference.id)
      return
    pending.value = true
    try {
      await requireDesktopApi().themes.request({ action: 'preference', preference: { id } })
    }
    catch {
      message.error(t('desktop.settings.saveFailed'))
    }
    finally {
      pending.value = false
    }
  }

  return { snapshot, pending, update }
}
