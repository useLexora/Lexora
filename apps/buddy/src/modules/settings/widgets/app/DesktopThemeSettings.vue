<script setup lang="ts">
import type { ThemeDescriptor } from '@buddy-shared/theme/themeDocument'
import type { SelectGroupOption, SelectOption } from 'naive-ui'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { computed, h, useTemplateRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopSelect from '@/shared/ui/select/DesktopSelect.vue'
import { useThemePreference } from '@/theme/useThemePreference'
import { useSettingsContext } from '../../settingsContext'
import DesktopSettingRow from '../shared/DesktopSettingRow.vue'
import DesktopSettingsGroup from '../shared/DesktopSettingsGroup.vue'
import DesktopThemeOption from './DesktopThemeOption.vue'

interface ThemeOption extends SelectOption {
  source?: string
  swatch?: string
  preview?: ThemeDescriptor['preview']
}

const props = defineProps<{ language: BuddyLocale }>()
const { t } = useBuddyI18n(() => props.language)
const themeSelect = useTemplateRef('themeSelect')
const { snapshot, pending, update } = useThemePreference(() => props.language, () => themeSelect.value?.$el)
const { registry } = useSettingsContext()
const options = computed<Array<SelectGroupOption | SelectOption>>(() => {
  const groups = (['light', 'dark'] as const).map(appearance => ({
    type: 'group',
    key: appearance,
    label: t(appearance === 'light' ? 'desktop.settings.themeLight' : 'desktop.settings.themeDark'),
    children: snapshot.value.themes.filter(theme => theme.appearance === appearance).map((theme) => {
      const { label, packageName } = registry.themeText(theme, props.language)
      return {
        label,
        value: theme.id,
        source: packageName || t('desktop.settings.themeUser'),
        swatch: theme.swatch,
        preview: theme.preview,
      }
    }),
  } satisfies SelectGroupOption)).filter(group => group.children.length)
  const selected = snapshot.value.preference.id
  const themes: Array<SelectGroupOption | ThemeOption> = [{ label: t('desktop.settings.themeSystem'), value: 'system', source: t('desktop.settings.themeSystemDescription') }, ...groups]
  if (selected !== 'system' && !snapshot.value.themes.some(theme => theme.id === selected))
    themes.unshift({ label: selected, value: selected, disabled: true, source: t('desktop.settings.themeUnavailable') })
  return themes
})
function renderLabel(option: ThemeOption | SelectGroupOption) {
  if (option.type === 'group')
    return h('span', { class: 'text-[11px] font-600 tracking-wide' }, String(option.label))
  const theme = option as ThemeOption
  return h(DesktopThemeOption, { label: String(theme.label), source: theme.source ?? '', swatch: theme.swatch, preview: theme.preview, system: theme.value === 'system' })
}
</script>

<template>
  <DesktopSettingsGroup>
    <DesktopSettingRow v-slot="{ controlAttrs }" :label="t('desktop.settings.theme')">
      <DesktopSelect
        ref="themeSelect"
        v-bind="controlAttrs"
        data-testid="desktop-theme-select"
        filterable
        :options="options"
        :value="snapshot.preference.id"
        :render-label="renderLabel"
        :theme-overrides="{ peers: { InternalSelection: { heightMedium: '48px' }, InternalSelectMenu: { optionHeightMedium: '52px' } } }"
        :disabled="pending"
        @update:value="update"
      />
    </DesktopSettingRow>
    <p v-if="snapshot.unavailable" class="m-0 text-xs text-muted">
      {{ t('desktop.settings.themeFallback') }}
    </p>
  </DesktopSettingsGroup>
</template>
