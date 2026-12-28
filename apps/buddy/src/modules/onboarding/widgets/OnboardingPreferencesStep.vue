<script setup lang="ts">
import type { DesktopUpdateCapabilities } from '@buddy-electron/shared/desktopUpdates'
import type { OnboardingPreferences } from '../state/useDesktopOnboarding'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import type { AppIconDraft } from '@/modules/settings'
import { NSwitch, NTooltip } from 'naive-ui'
import { computed, shallowRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { DesktopNavigationLayoutPicker, DesktopSettingRow } from '@/modules/settings/ui'
import OnboardingAppIconPicker from './OnboardingAppIconPicker.vue'

const props = defineProps<{ icon: AppIconDraft, language: BuddyLocale, capabilities?: DesktopUpdateCapabilities, disabled: boolean }>()
const preferences = defineModel<OnboardingPreferences>({ required: true })
const { t } = useBuddyI18n(() => props.language)
const hovered = shallowRef<string | null>(null)
const focused = shallowRef<string | null>(null)
const toggles = computed(() => [
  { field: 'updateNotificationsEnabled' as const, label: t('desktop.update.autoCheck'), description: t('onboarding.autoCheckHint'), reason: props.capabilities?.automaticCheck ? null : t('desktop.update.autoCheckUnavailable') },
  { field: 'autoDownloadUpdates' as const, label: t('desktop.update.autoDownload'), description: t(preferences.value.updateNotificationsEnabled ? 'onboarding.autoDownloadHint' : 'desktop.update.autoDownloadPaused'), reason: props.capabilities?.download ? null : t('desktop.update.autoDownloadUnavailable') },
])
function update<K extends keyof OnboardingPreferences>(key: K, value: OnboardingPreferences[K]) {
  preferences.value = { ...preferences.value, [key]: value }
}
</script>

<template>
  <div class="grid gap-4">
    <section class="grid min-w-0 gap-2 [--layout-preview-height:4rem]">
      <h2 class="m-0 text-[14px] font-600">
        {{ t('desktop.settings.navigationLayout') }}
      </h2>
      <DesktopNavigationLayoutPicker :value="preferences.navigationLayout" :language="language" :disabled="disabled" :aria-label="t('desktop.settings.navigationLayout')" @update:value="update('navigationLayout', $event)" />
    </section>
    <section class="grid min-w-0 gap-2">
      <div>
        <h2 class="m-0 text-[14px] font-600">
          {{ t('desktop.settings.appIcon') }}
        </h2>
        <p class="m-0 mt-1 text-[13px] text-muted leading-5">
          {{ t('onboarding.iconDescription') }}
        </p>
      </div>
      <OnboardingAppIconPicker :icon="icon" :language="language" :disabled="disabled" mode="preferences" />
    </section>
    <section class="grid min-w-0 [--setting-control-min:0px] [--setting-control-max:max-content] [--setting-row-height:3.25rem] [--setting-row-px:0px] [--setting-row-py:0.375rem]">
      <DesktopSettingRow v-for="toggle in toggles" :key="toggle.field" v-slot="{ controlAttrs }" :label="toggle.label" :description="toggle.description" toggle>
        <NTooltip trigger="manual" :show="!!toggle.reason && (hovered === toggle.field || focused === toggle.field)">
          <template #trigger>
            <span
              class="inline-flex rounded-micro ui-focus-ring"
              :tabindex="toggle.reason ? 0 : undefined" :role="toggle.reason ? 'group' : undefined"
              :aria-labelledby="toggle.reason ? controlAttrs['aria-labelledby'] : undefined" :aria-description="toggle.reason ?? undefined"
              @mouseenter="hovered = toggle.field" @mouseleave="hovered = null"
              @focus="focused = toggle.field" @blur="focused = null" @keydown.esc="hovered = null; focused = null"
            >
              <NSwitch v-bind="controlAttrs" :round="false" :value="preferences[toggle.field]" :disabled="disabled || !!toggle.reason" :aria-disabled="disabled || !!toggle.reason" @update:value="update(toggle.field, $event)" />
            </span>
          </template>
          {{ toggle.reason }}
        </NTooltip>
      </DesktopSettingRow>
    </section>
  </div>
</template>
