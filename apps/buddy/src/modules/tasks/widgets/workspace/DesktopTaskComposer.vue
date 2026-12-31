<script setup lang="ts">
import type { BuddyActorReference, BuddyMessageQuote } from '@buddy-shared/conversation/buddyUserContent'
import type { TaskComposerHostProps } from './typing'
import type { ChatComposerSubmitPayload } from '@/modules/prompt-input'
import { computed, useTemplateRef } from 'vue'
import { useRouter } from 'vue-router'
import { desktopRouteLocations } from '@/shared/navigation/desktopRoutes'
import { useDesktopUi } from '@/shared/ui/desktopUiContext'
import { useTaskEnvironment } from '../../taskContext'
import ChatMessageQueue from '../composer/ChatMessageQueue.vue'
import DesktopChatComposer from '../composer/DesktopChatComposer.vue'
import { useComposerSubmissionFocus } from './useComposerSubmissionFocus'
import { useTaskComposer } from './useTaskComposer'

const props = defineProps<TaskComposerHostProps>()
defineSlots<{ leadingContext?: () => unknown, decoration?: () => unknown }>()
const router = useRouter()
const { chat, mentionMultiSelectShortcut, mentionPreviousTabShortcut, mentionNextTabShortcut, mentionBackShortcut, platform } = useDesktopUi()
const { browser, preferredBrowserSource } = useTaskEnvironment()
const browserMentions = computed(() => {
  const target = props.composer.target.value
  return 'conversationId' in target
    ? { api: browser, conversationId: target.conversationId, preferredSource: preferredBrowserSource?.value ?? 'builtin' as const }
    : undefined
})
const composerRef = useTemplateRef<InstanceType<typeof DesktopChatComposer>>('composerRef')
defineExpose({
  focus: () => composerRef.value?.focus(),
  openModelSelector: () => composerRef.value?.openModelSelector(),
  quote: (quote: BuddyMessageQuote) => composerRef.value?.quote(quote) ?? 'unavailable',
  mentionActor: (reference: BuddyActorReference) => composerRef.value?.mentionActor(reference) ?? false,
})

const { bindings, sendMessage } = useTaskComposer(props)
const { withSubmissionFocus } = useComposerSubmissionFocus({
  draftId: () => props.composer.draftId.value,
  ready: () => props.focusReady && !bindings.value.isSending,
  inputElement: () => composerRef.value?.inputElement,
  restoreFocus: () => composerRef.value?.restoreFocus(),
})

async function handleSend(payload: ChatComposerSubmitPayload) {
  await withSubmissionFocus(() => sendMessage(payload))
}
function manageSkills() {
  void router.push(desktopRouteLocations.skills(props.skillScopeId ?? null))
}
</script>

<template>
  <ChatMessageQueue
    :items="execution.queuedMessages.value"
    :recipient-names="execution.queueRecipientNames.value"
    :active-buddy-id="execution.inputExecution.value?.buddyId ?? execution.activeRun.value?.buddyId"
    :pending="execution.pendingQueueActions.value"
    :language="language"
    @cancel="execution.cancelQueuedMessage"
    @steer="execution.steerQueuedMessage"
  />
  <DesktopChatComposer
    ref="composerRef"
    v-bind="bindings"
    :browser-mentions="browserMentions"
    :speech-enabled="focusReady"
    :paste-text-as-attachment="chat.pasteTextAsAttachment"
    :chinese-input-triggers="chat.chineseInputTriggers"
    :mention-multi-select-shortcut="mentionMultiSelectShortcut"
    :mention-previous-tab-shortcut="mentionPreviousTabShortcut"
    :mention-next-tab-shortcut="mentionNextTabShortcut"
    :mention-back-shortcut="mentionBackShortcut"
    :mention-platform="platform"
    :deep-search="chat.deepSearch"
    :manage-skills="manageSkills"
    :has-queued-messages="execution.queuedMessages.value.length > 0"
    :inline-materials="inlineMaterials"
    :welcome-layout="welcomeLayout"
    @update:deep-search="composer.setDeepSearch"
    @attach="composer.selectAttachments"
    @retry-resource="composer.retryResource"
    @dismiss-interaction="composer.dismissInteraction"
    @send="handleSend"
    @stop="execution.cancelActiveRun"
    @update-content="composer.updateComposerContent"
    @update-effort="composer.setSelectedEffort"
    @update-permission-mode="composer.setPermissionMode"
    @update-model="composer.selectModel"
    @update-service-tier="composer.setSelectedServiceTier"
  >
    <template #decoration>
      <slot name="decoration" />
    </template>
    <template #leadingContext>
      <slot name="leadingContext" />
    </template>
  </DesktopChatComposer>
</template>
