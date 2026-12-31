<script setup lang="ts">
import type { DesktopUpdateDeliveryState, DesktopUpdateInstallation } from '@buddy-electron/shared/desktopUpdates'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { NAlert, NButton } from 'naive-ui'
import { computed } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { describeInstallationFailure, isInstallationUnconfirmed } from '../model/updateFeedback'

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
const title = computed(() => {
  const { version } = props.installation
  if (!failed.value)
    return t('desktop.update.installed', { version })
  return t(isInstallationUnconfirmed(props.installation) ? 'desktop.update.unconfirmedInstallTitle' : 'desktop.update.installationFailedTitle', { version })
})
</script>

<template>
  <aside class="fixed z-1900 right-[20px] bottom-[20px] w-[min(360px,_calc(100vw_-_40px))] shadow-soft" data-testid="update-installation-result" aria-live="polite">
    <NAlert
      :theme-overrides="{ color: 'var(--buddy-surface-raised)' }"
      :title="title"
      :type="failed ? 'warning' : 'success'" :show-icon="false" closable @close="emit('dismiss')"
    >
      <p class="mt-[4px] mb-0 text-fg text-[13px] leading-[1.6]">
        {{ failed ? describeInstallationFailure(installation, language, matching ? 'notice' : 'check', delivery) : t('desktop.update.reopenFailed') }}
      </p>
      <NButton v-if="failed" class="mt-[12px]" size="small" type="primary" :disabled="pending" @click="emit('open')">
        {{ t(matching ? 'desktop.update.view' : 'desktop.update.title') }}
      </NButton>
    </NAlert>
  </aside>
</template>
