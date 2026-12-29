<script setup lang="ts">
import type { DesktopOnboarding } from '../state/useDesktopOnboarding'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { Dismiss20Regular } from '@vicons/fluent'
import { onClickOutside, onKeyStroke, useActiveElement, useDocumentVisibility, useWindowFocus } from '@vueuse/core'
import { NButton, useMessage } from 'naive-ui'
import { computed, shallowRef, useTemplateRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { useAppIconDraft } from '@/modules/settings'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import OnboardingAppIconPicker from './OnboardingAppIconPicker.vue'

const props = defineProps<{ controller: DesktopOnboarding, language: BuddyLocale, canRemind: boolean }>()
const { t } = useBuddyI18n(() => props.language)
const message = useMessage()
const icon = useAppIconDraft()
const card = useTemplateRef<HTMLElement>('card')
const visible = shallowRef(false)
const { settings, iconGuideOpen, iconRestartPreview } = props.controller
const focused = useWindowFocus()
const visibility = useDocumentVisibility()
const activeElement = useActiveElement()
const ready = computed(() => props.canRemind && focused.value && visibility.value === 'visible' && !activeElement.value?.closest('input, textarea, [contenteditable="true"]'))

watch([icon.snapshot, ready], async ([current, available]) => {
  if (!current || visible.value)
    return
  if (current.configured || current.warning)
    iconGuideOpen.value = false
  else if (available)
    visible.value = true
  else
    return
  if (!await settings.updateSettings({ desktop: { appIconGuideSeen: true } }))
    message.error(t('desktop.settings.saveFailed'))
})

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

onClickOutside(card, dismiss)
onKeyStroke('Escape', (event) => {
  if (card.value && event.target === document.body && !event.defaultPrevented)
    dismiss()
})

async function confirm() {
  if (icon.busy.value || !await icon.commit())
    return
  iconRestartPreview.value = icon.restartPreview.value
  dismiss()
}
</script>

<template>
  <aside
    v-if="visible" ref="card" data-testid="app-icon-guide" :aria-label="t('onboarding.iconTitle')"
    class="absolute right-4 top-[calc(var(--buddy-titlebar-height)+var(--buddy-region-header-height)+0.5rem)] z-20 box-border w-[min(320px,calc(100vw-2rem))] rounded-[8px] border border-solid border-border bg-raised px-4 pt-2.5 pb-3 shadow-overlay"
    @keydown.esc.stop="dismiss"
  >
    <div class="flex items-center justify-between gap-3">
      <h2 class="m-0 text-sm text-fg font-600">
        {{ t('onboarding.iconTitle') }}
      </h2>
      <NButton class="buddy-icon-button" quaternary size="tiny" :disabled="icon.busy.value" :aria-label="t('common.close')" @click="dismiss">
        <DesktopIcon :component="Dismiss20Regular" :size="16" />
      </NButton>
    </div>
    <p class="mt-0.5 mb-1.5 text-[13px] text-muted">
      {{ t('onboarding.iconChoice') }}
    </p>
    <OnboardingAppIconPicker :icon="icon" :language="language" :disabled="icon.busy.value" mode="upgrade" />
    <div class="mt-2 flex items-center justify-between gap-3">
      <span class="text-xs text-muted">{{ t('onboarding.iconHint') }}</span>
      <NButton type="primary" size="small" :loading="icon.busy.value" @click="confirm">
        {{ t('onboarding.iconConfirm') }}
      </NButton>
    </div>
  </aside>
</template>
