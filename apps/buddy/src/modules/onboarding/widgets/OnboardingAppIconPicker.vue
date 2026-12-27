<script setup lang="ts">
import type { BuddyLocale } from '@/i18n/buddyI18n'
import type { AppIconDraft } from '@/modules/settings'
import { CUSTOM_APP_ICON_LIMIT } from '@buddy-electron/shared/desktopAppIcon'
import { NButton } from 'naive-ui'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { DesktopAppIconPicker } from '@/modules/settings/ui'

const props = defineProps<{ icon: AppIconDraft, language: BuddyLocale, disabled: boolean, mode: 'preferences' | 'upgrade' }>()
const { t } = useBuddyI18n(() => props.language)
</script>

<template>
  <DesktopAppIconPicker
    v-if="icon.snapshot.value" :snapshot="icon.snapshot.value" :mode="mode" :language="language"
    :aria-label="t('desktop.settings.appIcon')" :busy="disabled || icon.busy.value"
    @select="icon.select" @upload="icon.upload"
  />
  <div v-if="icon.error.value" role="alert" class="flex items-center gap-2 text-xs text-danger">
    {{ t(`desktop.settings.appIcon.${icon.error.value}`, { limit: CUSTOM_APP_ICON_LIMIT }) }}
    <NButton v-if="!icon.snapshot.value" size="small" :disabled="disabled" @click="icon.load">
      {{ t('desktop.settings.appIcon.retry') }}
    </NButton>
  </div>
</template>
