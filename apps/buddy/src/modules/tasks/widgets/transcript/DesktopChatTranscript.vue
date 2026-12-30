<script setup lang="ts">
import type { LocalArtifact } from '@buddy-shared/artifacts/artifactApi'
import type { LocalChangeSetSummary } from '@buddy-shared/changes/changeApi'
import type { LocalConversationBranch, LocalConversationTimelineItem, LocalOutlineMessage } from '@buddy-shared/conversation/conversationApi'
import type { UserQuestionRequest } from '@buddy-shared/questions/userQuestionApi'
import type { LocalRun, LocalRunOutput } from '@buddy-shared/runs/runApi'

import type { BuddyLocale } from '@/i18n/buddyI18n'
import type { ChatRunEventBuckets } from '@/modules/tasks/model/runs/typing'
import type {
  BuddyChatMessageListHandle,
  ChatMessageScrollAnchor,
  ChatMessageScrollMetrics,
  ChatSearchPosition,
} from '@/modules/tasks/widgets/transcript/chatMessageViewport'
import { NButton } from 'naive-ui'
import { computed, shallowRef, useTemplateRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { DesktopDeliveryRuleDialog } from '@/modules/delivery/ui'
import { projectChatFollowupMessageIds } from '@/modules/tasks/model/transcript/chatMessageActions'
import { createChatMessageBranchNavigatorProjector } from '@/modules/tasks/model/transcript/chatMessageBranches'
import { createChatTranscriptDisplayRowProjector } from '@/modules/tasks/model/transcript/chatMessageTime'
import { createChatRunTranscriptProjector } from '@/modules/tasks/model/transcript/chatRunTranscriptProjector'
import { createChatTranscriptProjector } from '@/modules/tasks/model/transcript/chatTranscriptProjection'
import BuddyChatMessageList from '@/modules/tasks/widgets/transcript/BuddyChatMessageList.vue'
import { useDesktopUi } from '@/shared/ui/desktopUiContext'
import { useExecutionTree } from '../../state/runs/chatExecutionContext'
import { useConversationOutline } from '../workspace/useConversationOutline'

defineOptions({ inheritAttrs: false })
const props = defineProps<{
  activeBranchId: string
  actionsDisabled: boolean
  branchNavigationDisabled?: boolean
  branches: ReadonlyArray<LocalConversationBranch>
  changeSets: ReadonlyArray<LocalChangeSetSummary>
  conversationId: string
  editingMessageId: string | null
  followupMessageId?: string | null
  hasOlderMessages: boolean
  isLoadingOlderMessages: boolean
  isRestoringPosition?: boolean
  language: BuddyLocale
  stoppingRunId?: string | null
  loadOutlineMessages: () => Promise<ReadonlyArray<LocalOutlineMessage>>
  runEventBuckets: ChatRunEventBuckets
  runOutputs: ReadonlyArray<LocalRunOutput>
  runs: ReadonlyArray<LocalRun>
  showReturnToLatest: boolean
  latestItemId?: string | null
  timelineItems: ReadonlyArray<LocalConversationTimelineItem>
  userQuestions?: readonly UserQuestionRequest[]
}>()

const emit = defineEmits<{
  retryQuestion: [requestId: string]
  activateBranch: [branchId: string]
  contentResize: [metrics: ChatMessageScrollMetrics]
  editUserMessage: [messageId: string]
  openArtifact: [artifact: LocalArtifact]
  openChanges: [changeSetId: string]
  readerLayoutIntent: []
  readerScrollIntent: [towardTail: boolean]
  regenerateAssistant: [sourceRunId: string]
  followupAssistant: [assistantMessageId: string, branchId: string]
  returnToLatest: []
  selectOutlineMessage: [messageId: string]
  scroll: [metrics: ChatMessageScrollMetrics, options?: { userInitiated?: boolean }]
}>()

defineSlots<{ tail?: () => unknown }>()

const messageList = useTemplateRef<BuddyChatMessageListHandle>('messageList')
const { chat } = useDesktopUi()
const activeBranchId = computed(() => props.activeBranchId)
const activeConversationId = computed(() => props.conversationId)
const runTranscriptProjector = createChatRunTranscriptProjector()
const executionTree = useExecutionTree()
const { t } = useBuddyI18n(() => props.language)
const reminderId = shallowRef<string | null>(null)
const reminderRun = computed(() => reminderId.value ? runningRoot(reminderId.value) : null)
watch([activeConversationId, activeBranchId], () => {
  reminderId.value = null
})

function runningRoot(runId: string) {
  if (props.stoppingRunId === runId)
    return
  const execution = executionTree?.groups.value.byRun.get(runId)
  if (execution && execution.kind !== 'root')
    return
  return props.runs.findLast(run => run.id === runId && run.conversationId === props.conversationId
    && run.branchId === props.activeBranchId && run.purpose === 'chat' && run.status === 'running'
    && (run.rootRunId === undefined || run.rootRunId === run.id))
}

const transcriptProjector = createChatTranscriptProjector()
const displayRowProjector = createChatTranscriptDisplayRowProjector()
const branchNavigatorProjector = createChatMessageBranchNavigatorProjector()
const runProjections = computed(() => runTranscriptProjector.project(
  props.runEventBuckets,
  props.runs,
))
const userQuestions = computed(() => props.userQuestions?.filter(request => request.conversationId === props.conversationId && request.branchId === props.activeBranchId))
const transcriptProjection = computed(() => transcriptProjector.project({
  executionGroups: executionTree?.groups.value,
  userQuestions: userQuestions.value,
  executionInputs: executionTree?.conversationId.value === props.conversationId && executionTree.branchId.value === props.activeBranchId ? executionTree.inputs.value : undefined,
  changeSets: props.changeSets,
  outputs: props.runOutputs,
  runProjections: runProjections.value,
  runs: props.runs,
  timelineItems: props.timelineItems,
}))
const displayRows = computed(() => displayRowProjector.project(transcriptProjection.value))
const followupMessageIds = computed(() => projectChatFollowupMessageIds(
  transcriptProjection.value.rows,
  new Set(props.runs.filter(run => run.status === 'completed').map(run => run.id)),
))
const branchNavigators = computed(() => branchNavigatorProjector.project(
  transcriptProjection.value,
  props.branches,
  props.activeBranchId,
  props.timelineItems,
))
const {
  items: outlineItems,
  failed: outlineFailed,
  isLoading: outlineLoading,
  prepare: prepareOutline,
} = useConversationOutline({
  activeBranchId,
  activeConversationId,
  loadMessages: () => props.loadOutlineMessages(),
  tail: computed(() => props.latestItemId ?? null),
  revision: computed(() => props.runs[0]?.status ?? ''),
})

function prepareTurnReplacement(messageId: string, following: boolean) {
  messageList.value?.prepareTurnReplacement(messageId, following)
}

function finishTurnReplacement() {
  messageList.value?.finishTurnReplacement()
}

function captureScrollAnchor(): ChatMessageScrollAnchor | null {
  return messageList.value?.captureScrollAnchor() ?? null
}

function hasScrollAnchor(anchor: ChatMessageScrollAnchor): boolean {
  return messageList.value?.hasScrollAnchor(anchor) ?? false
}

function highlightMessage(messageId: string) {
  messageList.value?.highlightMessage(messageId)
}

function readScrollMetrics(): ChatMessageScrollMetrics | null {
  return messageList.value?.readScrollMetrics() ?? null
}

function restoreScrollAnchor(anchor: ChatMessageScrollAnchor): ChatMessageScrollMetrics | null {
  return messageList.value?.restoreScrollAnchor(anchor) ?? null
}

function scrollToResult(resultRunId: string, current: () => boolean): ChatMessageScrollMetrics | null {
  return messageList.value?.scrollToResult(resultRunId, current) ?? null
}

function scrollToMessage(
  messageId: string,
  behavior?: ScrollBehavior,
  search?: ChatSearchPosition,
): ChatMessageScrollMetrics | null {
  return messageList.value?.scrollToMessage(messageId, behavior, search) ?? null
}

function scrollToTail(): ChatMessageScrollMetrics | null {
  return messageList.value?.scrollToTail() ?? null
}

defineExpose<BuddyChatMessageListHandle>({
  prepareTurnReplacement,
  finishTurnReplacement,
  captureScrollAnchor,
  hasScrollAnchor,
  highlightMessage,
  readScrollMetrics,
  restoreScrollAnchor,
  scrollToResult,
  scrollToMessage,
  scrollToTail,
})
</script>

<template>
  <BuddyChatMessageList
    ref="messageList"
    v-bind="$attrs"
    :active-branch-id="activeBranchId"
    :actions-disabled="actionsDisabled"
    :branch-navigation-disabled="branchNavigationDisabled"
    :branch-navigators="branchNavigators"
    :conversation-id="conversationId"
    :display-rows="displayRows"
    :editing-message-id="editingMessageId"
    :followup-message-id="followupMessageId"
    :followup-message-ids="followupMessageIds"
    :has-older-messages="hasOlderMessages"
    :is-loading-older-messages="isLoadingOlderMessages"
    :is-restoring-position="isRestoringPosition"
    :language="language"
    :stopping-run-id="stoppingRunId"
    :outline-items="outlineItems"
    :outline-position="chat.outlinePosition"
    :outline-loading="outlineLoading"
    :outline-failed="outlineFailed"
    :show-return-to-latest="showReturnToLatest"
    @retry-question="emit('retryQuestion', $event)"
    @activate-branch="emit('activateBranch', $event)"
    @content-resize="emit('contentResize', $event)"
    @edit-user-message="emit('editUserMessage', $event)"
    @open-artifact="emit('openArtifact', $event)"
    @open-changes="emit('openChanges', $event)"
    @prepare-outline="prepareOutline"
    @reader-layout-intent="emit('readerLayoutIntent')"
    @regenerate-assistant="emit('regenerateAssistant', $event)"
    @followup-assistant="(messageId, branchId) => emit('followupAssistant', messageId, branchId)"
    @reader-scroll-intent="emit('readerScrollIntent', $event)"
    @return-to-latest="emit('returnToLatest')"
    @select-outline-message="emit('selectOutlineMessage', $event)"
    @scroll="(metrics, options) => emit('scroll', metrics, options)"
  >
    <template #activityAction="{ runId }">
      <NButton v-if="runningRoot(runId)" size="tiny" quaternary @click="reminderId = runId">
        {{ t('delivery.title.run') }}
      </NButton>
    </template>
    <template v-if="$slots.tail" #tail>
      <slot name="tail" />
    </template>
  </BuddyChatMessageList>
  <DesktopDeliveryRuleDialog
    v-if="reminderRun" :key="reminderRun.id" :language="language"
    :subject="{ scope: 'run', runId: reminderRun.id }"
    :label="t('delivery.runStarted', { time: new Date(reminderRun.startedAt).toLocaleString(language) })"
    @close="reminderId = null"
  />
</template>
