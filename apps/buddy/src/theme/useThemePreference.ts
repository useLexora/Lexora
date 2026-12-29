import type { MaybeRefOrGetter } from 'vue'
import { useMessage } from 'naive-ui'
import { shallowRef, toValue } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { selectDesktopTheme } from './desktopThemeState'
import { useDesktopTheme } from './useDesktopTheme'

export function useThemePreference(language: MaybeRefOrGetter<string>, anchor: MaybeRefOrGetter<Element | null | undefined>) {
  const { snapshot } = useDesktopTheme()
  const { t } = useBuddyI18n(language)
  const message = useMessage()
  const pending = shallowRef(false)

  async function update(id: string) {
    if (pending.value || id === snapshot.value.preference.id)
      return
    pending.value = true
    try {
      await selectDesktopTheme(id, toValue(anchor)?.getBoundingClientRect())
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
