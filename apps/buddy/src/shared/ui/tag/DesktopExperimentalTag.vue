<script setup lang="ts">
import type { GlobalThemeOverrides } from 'naive-ui'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { NTag } from 'naive-ui'
import { useBuddyI18n } from '@/i18n/buddyI18n'

const props = defineProps<{ language: BuddyLocale }>()
const { t } = useBuddyI18n(() => props.language)
const themeOverrides: GlobalThemeOverrides['Tag'] = {
  heightTiny: '18px',
  fontWeightStrong: '600',
  colorBordered: 'var(--buddy-status-warning-surface)',
  textColor: 'var(--buddy-status-warning-text)',
  border: '1px solid var(--buddy-status-warning-border)',
}
</script>

<template>
  <NTag size="tiny" strong class="flex-none" :theme-overrides="themeOverrides">
    {{ t('desktop.settings.experimental') }}
  </NTag>
</template>
