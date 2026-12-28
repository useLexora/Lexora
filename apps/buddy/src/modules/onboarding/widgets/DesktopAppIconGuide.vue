<script setup lang="ts">
import type { DesktopOnboarding } from '../state/useDesktopOnboarding'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { NButton, NModal, useMessage } from 'naive-ui'
import { shallowRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { useAppIconDraft } from '@/modules/settings'
import OnboardingAppIconPicker from './OnboardingAppIconPicker.vue'

const props = defineProps<{ controller: DesktopOnboarding, language: BuddyLocale }>()
const { t } = useBuddyI18n(() => props.language)
const message = useMessage()
const icon = useAppIconDraft()
const visible = shallowRef(false)
const { settings, iconGuideOpen, iconRestartPreview } = props.controller

watch(icon.snapshot, async (current) => {
  if (!current)
    return
  visible.value = !current.configured && !current.warning
  if (!visible.value)
    iconGuideOpen.value = false
  if (!await settings.updateSettings({ desktop: { appIconGuideSeen: true } }))
    message.error(t('desktop.settings.saveFailed'))
}, { once: true })

watch(icon.error, (error) => {
  if (error === 'readFailed') {
    iconGuideOpen.value = false
    message.error(t('desktop.settings.appIcon.readFailed'))
  }
})

function dismiss() {
  if (!icon.busy.value)
    iconGuideOpen.value = false
}

async function confirm() {
  if (icon.busy.value || !await icon.commit())
    return
  iconRestartPreview.value = icon.restartPreview.value
  dismiss()
}
</script>

<template>
  <NModal
    :show="visible" preset="card" class="w-[min(496px,calc(100vw-3rem))]" data-testid="app-icon-guide"
    :title="t('onboarding.iconTitle')" :aria-label="t('onboarding.iconTitle')" :bordered="false"
    :closable="!icon.busy.value" :mask-closable="!icon.busy.value" :close-on-esc="!icon.busy.value" @update:show="dismiss"
  >
    <p class="m-0 mb-4 text-sm text-muted">
      {{ t('onboarding.iconChoice') }}
    </p>
    <OnboardingAppIconPicker :icon="icon" :language="language" :disabled="icon.busy.value" mode="upgrade" />
    <div class="mt-5 flex items-center justify-between gap-4">
      <span class="text-xs text-muted">{{ t('onboarding.iconHint') }}</span>
      <NButton type="primary" :loading="icon.busy.value" @click="confirm">
        {{ t('onboarding.iconConfirm') }}
      </NButton>
    </div>
  </NModal>
</template>
