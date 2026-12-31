<script setup lang="ts">
import type { TaskNoticesProps } from './typing'
import type { DesktopSettingsCategory } from '@/shared/navigation/desktopRoutes'
import { Dismiss16Regular } from '@vicons/fluent'
import { NAlert, NButton } from 'naive-ui'
import { computed, onScopeDispose, shallowRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import DesktopChatStatus from './DesktopChatStatus.vue'

const props = defineProps<TaskNoticesProps>()
const emit = defineEmits<{
  openSettings: [category: DesktopSettingsCategory]
  selectModel: []
}>()
const { t } = useBuddyI18n(() => props.language)
const visibleChatBlocker = computed(() => props.status.visibleChatBlocker.value)
const canRestartRuntime = computed(() => props.status.canRestartRuntime.value)
const runtimeError = computed(() => props.status.runtimeError.value)
const runtimeState = computed(() => props.status.runtimeState.value)
const editingMessageId = computed(() => props.execution.editingMessageId.value)
const checkingSubmission = computed(() => props.execution.checkingSubmission.value)
const blocked = computed(() => props.execution.blockedSubmission.value)
const opening = shallowRef<AbortController>()
const openFailed = shallowRef(false)
function reset() {
  opening.value?.abort()
  opening.value = undefined
  openFailed.value = false
}
watch(blocked, reset)
onScopeDispose(reset)

async function viewTask() {
  const open = blocked.value?.openTask
  if (!open || opening.value)
    return
  openFailed.value = false
  const controller = opening.value = new AbortController()
  const opened = await open(controller.signal).catch(() => false)
  if (!controller.signal.aborted) {
    openFailed.value = !opened
    opening.value = undefined
  }
}
</script>

<template>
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

  <NAlert v-if="blocked" type="warning" :bordered="false" role="status">
    {{ t('desktop.recovery.submittedInput') }}
    <NButton v-if="blocked.openTask" text type="primary" :loading="!!opening" @click="viewTask">
      {{ t('desktop.recovery.openTask') }}
    </NButton>
    <span v-if="openFailed" role="alert">{{ t('desktop.recovery.openFailed') }}</span>
  </NAlert>
  <NAlert v-else-if="checkingSubmission" type="warning" :bordered="false" role="status">
    {{ t(editingMessageId ? 'desktop.recovery.editUnknown' : 'desktop.chat.commandResultUnknown') }}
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
