<script setup lang="ts">
import type { DesktopUpdateDeliveryState, DesktopUpdateInstallation } from '@buddy-electron/shared/desktopUpdates'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { NAlert, NButton } from 'naive-ui'
import { computed } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { describeInstallationFailure } from '../model/updateFeedback'

const props = defineProps<{
  installation: DesktopUpdateInstallation
  delivery?: DesktopUpdateDeliveryState
  matching: boolean
  language: BuddyLocale
  pending: boolean
}>()
const emit = defineEmits<{ open: [], dismiss: [] }>()
const { t } = useBuddyI18n(() => props.language)
const failed = computed(() => props.installation.outcome === 'failed')
</script>

<template>
  <aside class="fixed z-1900 right-[20px] bottom-[20px] w-[min(360px,_calc(100vw_-_40px))] shadow-soft" data-testid="update-installation-result" aria-live="polite">
    <NAlert
      :theme-overrides="{ color: 'var(--buddy-surface-raised)' }"
      :title="t(failed ? 'desktop.update.installationFailedTitle' : 'desktop.update.installed', { version: installation.version })"
      :type="failed ? 'warning' : 'success'" :show-icon="false" closable @close="emit('dismiss')"
    >
      <p class="mt-[4px] mb-0 text-fg text-[13px] leading-[1.6]">
        {{ failed ? describeInstallationFailure(installation, language, matching, delivery) : t('desktop.update.reopenFailed') }}
      </p>
      <NButton v-if="failed" class="mt-[12px]" size="small" type="primary" :disabled="pending" @click="emit('open')">
        {{ t(matching ? 'desktop.update.view' : 'desktop.update.title') }}
      </NButton>
    </NAlert>
  </aside>
</template>
