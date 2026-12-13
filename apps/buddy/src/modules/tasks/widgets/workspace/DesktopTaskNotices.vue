<script setup lang="ts">
import type { TaskNoticesProps } from './typing'
import type { DesktopSettingsCategory } from '@/shared/navigation/desktopRoutes'
import { Dismiss16Regular } from '@vicons/fluent'
import { NAlert, NButton } from 'naive-ui'
import { computed, inject } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { reviewOperationKey } from '@/shared/navigation/reviewOperation'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import DesktopChatStatus from './DesktopChatStatus.vue'
import DesktopDraftRestorationNotice from './DesktopDraftRestorationNotice.vue'

const props = defineProps<TaskNoticesProps>()
const emit = defineEmits<{
  focusComposer: []
  openSettings: [category: DesktopSettingsCategory]
  selectModel: []
}>()
const { t } = useBuddyI18n(() => props.language)
const restorationConflict = computed(() => props.restoration.conflict.value)
const restorationState = computed(() => props.restoration.state.value)
const initializingFreshDraft = computed(() => props.restoration.freshDraft?.value
  && (restorationState.value === 'pending' || restorationState.value === 'restoring'))
const visibleChatBlocker = computed(() => props.status.visibleChatBlocker.value)
const canRestartRuntime = computed(() => props.status.canRestartRuntime.value)
const runtimeError = computed(() => props.status.runtimeError.value)
const runtimeState = computed(() => props.status.runtimeState.value)
const editingMessageId = computed(() => props.execution.editingMessageId.value)
const editRecovery = computed(() => props.execution.editRecovery.value)
const reviewOperation = inject(reviewOperationKey, null)
</script>

<template>
  <DesktopDraftRestorationNotice
    v-if="!initializingFreshDraft"
    :conflict="restorationConflict"
    :language="language"
    :resolve-conflict="restoration.resolveConflict"
    :restore="restoration.restore"
    :state="restorationState"
    @resolved="emit('focusComposer')"
  />
  <DesktopChatStatus
    :blocker="visibleChatBlocker"
    :can-restart-runtime="canRestartRuntime"
    :language="language"
    :runtime-error="runtimeError"
    :runtime-status="runtimeState.status"
    @dismiss-blocker="status.dismissChatBlocker"
    @open-settings="emit('openSettings', $event)"
    @restart-runtime="status.restartRuntime"
    @select-model="emit('selectModel')"
  />

  <NAlert v-if="editRecovery" type="warning" :bordered="false" role="alert">
    {{ editRecovery.message }}
    <NButton v-if="reviewOperation" size="small" class="mt-2 block" @click="reviewOperation(editRecovery.recoveryId)">
      {{ t('desktop.recovery.reviewEdit') }}
    </NButton>
  </NAlert>
  <article v-if="editingMessageId" class="desktop-chat-page__editing grid min-h-11 grid-cols-[auto_minmax(0,_1fr)_auto] items-center gap-[0.55rem] border-1 border-solid border-accent-border rounded-[0.625rem] bg-accent-surface text-accent-on-surface pt-[0.4rem] pr-[0.45rem] pb-[0.4rem] pl-[0.65rem]" role="status">
    <DesktopIcon class="desktop-chat-page__editing-icon" name="edit" />
    <strong>{{ t('desktop.chat.editingHistoryMessage') }}</strong>
    <NButton
      class="buddy-icon-button"
      quaternary
      size="tiny"
      :aria-label="t('common.cancel')"
      @click="execution.cancelEditUserMessage"
    >
      <template #icon>
        <DesktopIcon :component="Dismiss16Regular" />
      </template>
    </NButton>
  </article>
</template>

<style scoped lang="scss">
.desktop-chat-page__editing {
  strong {
    font-size: 0.82rem;
    font-weight: 650;
    line-height: 1.4;
  }

  .buddy-icon-button {
    width: 1.75rem;
    height: 1.75rem;
    color: var(--buddy-accent-text);
  }
}

.desktop-chat-page__editing-icon {
  color: var(--buddy-accent-text);
  font-size: 1.1rem;
}
</style>
