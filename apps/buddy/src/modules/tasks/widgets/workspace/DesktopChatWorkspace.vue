<script setup lang="ts">
import type { LocalArtifact } from '@buddy-shared/artifacts/artifactApi'
import type { LocalConversationTimelineItem } from '@buddy-shared/conversation/conversationApi'
import type { LocalConversationTreeNode } from '@buddy-shared/conversation/conversationTree'
import type { BuddyChatMessageListHandle } from '../transcript/chatMessageViewport'
import type { ChatWorkspaceEmits, ChatWorkspaceProps } from './typing'
import { readBuddyUserMessageContent } from '@buddy-shared/conversation/buddyUserContent'
import { conversationTreePreview } from '@buddy-shared/conversation/conversationTreePreview'
import { computed, defineAsyncComponent, nextTick, shallowRef, useTemplateRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopRuntimePane from '@/platform/runtime/DesktopRuntimePane.vue'
import WorkbenchSlot from '@/shared/ui/contributions/WorkbenchSlot.vue'
import { getChatMessageDisplayText } from '../../model/transcript/chatMessageContent'
import { useConversationCanvasBranchNavigation } from '../../state/conversations/useConversationCanvasBranchNavigation'
import { useConversationNodeDetail } from '../../state/conversations/useConversationNodeDetail'
import { provideExecutionTree } from '../../state/runs/chatExecutionContext'
import ConversationNodeDetail from '../canvas/ConversationNodeDetail.vue'
import { useConversationDetailResize } from '../canvas/useConversationDetailResize'
import BuddyUserQuestions from '../questions/BuddyUserQuestions.vue'
import { useChatQuoteNavigation } from '../quotes/useChatQuoteNavigation'
import { useTaskResultRead } from '../task-index/useTaskResultRead'
import { useProvideChatActorMention } from '../transcript/chatActorMentionContext'
import { provideChatBuddyIdentity } from '../transcript/chatBuddyIdentity'
import DesktopChatTranscript from '../transcript/DesktopChatTranscript.vue'
import DesktopChatWelcome from '../welcome/DesktopChatWelcome.vue'
import DesktopWelcomeCompanion from '../welcome/DesktopWelcomeCompanion.vue'
import ChatSelectionQuoteMenu from './ChatSelectionQuoteMenu.vue'
import DesktopFollowupContext from './DesktopFollowupContext.vue'
import DesktopTaskComposer from './DesktopTaskComposer.vue'
import DesktopTaskNotices from './DesktopTaskNotices.vue'
import { useChatWorkspace } from './useChatWorkspace'

const props = withDefaults(defineProps<ChatWorkspaceProps>(), { active: true })
const emit = defineEmits<ChatWorkspaceEmits>()
defineSlots<{
  composerLeadingContext?: () => unknown
}>()
const executionTree = provideExecutionTree(props.workspace.executionTree)
provideChatBuddyIdentity(() => [
  ...props.workspace.transcript.runs.value,
  ...executionTree.records.value.map(execution => ({ id: execution.runId, buddyId: execution.buddyId })),
])
const DesktopConversationCanvas = defineAsyncComponent(() => import('../canvas/DesktopConversationCanvas.vue'))
const composerRef = useTemplateRef<InstanceType<typeof DesktopTaskComposer>>('composerRef')
function canMentionActor(actorId: string) {
  return props.active && props.workspace.status.runtimeState.value.status === 'ready'
    && !props.workspace.status.isClosing.value
    && !props.workspace.execution.isSending.value
    && !props.workspace.execution.isMutatingBranch.value
    && props.workspace.session.members.memberIds.value.includes(actorId)
}
useProvideChatActorMention({
  canMentionActor,
  mentionActor: (reference) => {
    if (canMentionActor(reference.actorId))
      composerRef.value?.mentionActor(reference)
  },
})
const canvasRef = useTemplateRef<InstanceType<typeof DesktopConversationCanvas>>('canvasRef')
const canvasVisited = shallowRef(false)
const nodeDetail = useConversationNodeDetail({
  load: input => props.workspace.context.getNodeDetail(input),
  conversationId: computed(() => props.workspace.session.activeConversationId.value),
  language: computed(() => props.workspace.language.value),
  runs: computed(() => props.workspace.transcript.runs.value),
  runEventBuckets: computed(() => props.workspace.transcript.runEventBuckets.value),
  runOutputs: computed(() => props.workspace.transcript.runOutputs.value),
  changeSets: computed(() => props.workspace.transcript.changeSets.value),
  userQuestions: computed(() => props.workspace.questions.records.value),
})
const canvasBranchNavigation = useConversationCanvasBranchNavigation({
  active: computed(() => props.active && props.viewMode === 'canvas'),
  activeBranchId: computed(() => props.workspace.session.activeBranchId.value),
  activeConversationId: computed(() => props.workspace.session.activeConversationId.value),
  branches: computed(() => props.workspace.transcript.branches.value),
  tree: computed(() => props.workspace.tree.data.value),
  activateBranch: (branchId, canvasNodeId) => props.workspace.transcript.activateBranch(branchId, false, canvasNodeId),
})
const detailVisible = computed(() => props.viewMode === 'canvas' && nodeDetail.visible.value)
const selectedNodeId = computed(() => {
  const target = detailVisible.value ? nodeDetail.target.value : null
  return props.workspace.tree.data.value?.nodes.find(node => target?.kind === 'question'
    ? node.kind === 'question' && node.messageId === target.messageId
    : target?.kind === 'answer' && node.kind === 'answer' && node.attempts.some(attempt => attempt.runId === target.runId))?.id ?? null
})
const pageRef = useTemplateRef<HTMLElement>('pageRef')
const detailResize = useConversationDetailResize(pageRef, detailVisible)
const editingQuestion = computed(() => nodeDetail.target.value?.kind === 'question'
  && props.workspace.execution.editingMessageId.value === nodeDetail.target.value.messageId)
const composerVisible = computed(() => !props.workspace.session.activeConversation.value?.archivedAt && (!detailVisible.value || nodeDetail.target.value?.kind === 'answer' || editingQuestion.value))
const followup = computed(() => {
  const target = props.workspace.composer.target.value
  return target.kind === 'message_followup' ? target : null
})
const canvasSubmissionAllowed = computed(() => !canvasBranchNavigation.blocksSend.value
  || (followup.value !== null && !canvasBranchNavigation.isSwitching.value))
const followupPreview = computed(() => {
  const target = followup.value
  if (!target)
    return ''
  const timeline: readonly LocalConversationTimelineItem[] = props.workspace.transcript.timelineItems.value
  const message = timeline.find(item => item.kind === 'message' && item.id === target.assistantMessageId)
  if (message?.kind === 'message') {
    const text = getChatMessageDisplayText(message)
    if (text.trim())
      return conversationTreePreview(text)
    const group = message.runId ? executionTree.groups.value.byRoot.get(message.runId) : null
    const runIds = new Set(group?.records.map(record => record.runId) ?? [])
    for (const item of timeline.toReversed()) {
      if (item.kind !== 'message' || item.role !== 'assistant' || !item.runId || item.runId === message.runId || !runIds.has(item.runId))
        continue
      const text = getChatMessageDisplayText(item)
      if (text.trim())
        return conversationTreePreview(text)
    }
  }
  return props.workspace.tree.data.value?.nodes.find(node => node.messageId === target.assistantMessageId)?.text ?? ''
})
const { t } = useBuddyI18n(() => props.workspace.language.value)
watch(() => props.viewMode, (value) => {
  if (value === 'canvas') {
    canvasVisited.value = true
  }
  else {
    nodeDetail.close()
    canvasBranchNavigation.clear()
  }
}, { immediate: true })
watch(() => props.active, (active) => {
  if (!active && canvasBranchNavigation.blocksSend.value)
    closeNodeDetail()
})
watch(() => [props.active, props.viewMode, props.workspace.tree.revealNodeId.value, props.workspace.tree.data.value] as const, () => {
  if (!props.active || props.viewMode !== 'canvas')
    return
  const nodeId = props.workspace.tree.revealNodeId.value
  if (!nodeId)
    return
  const node = props.workspace.tree.data.value?.nodes.find(item => item.id === nodeId)
  if (!node)
    return
  nodeDetail.open(node)
  props.workspace.tree.revealNode(null)
  void nextTick(() => canvasRef.value?.focusNode(nodeId))
}, { immediate: true })
const messageList = useTemplateRef<BuddyChatMessageListHandle>('messageList')
const { isEmpty, isLoading, language, regenerateAssistant, transcriptBindings, viewport, welcomeVariant } = useChatWorkspace(props, messageList)
watch([pageRef, isLoading], ([element, loading], _, cleanup) => {
  if (!element || loading)
    return
  let cancelled = false
  cleanup(() => cancelled = true)
  void nextTick(() => {
    if (!cancelled)
      emit('ready')
  })
}, { flush: 'post' })
useTaskResultRead({
  root: pageRef,
  conversationId: computed(() => props.workspace.session.activeConversationId.value),
  marks: () => props.workspace.marks,
  disabled: computed(() => !props.active || isLoading.value
    || (props.viewMode !== 'canvas' && (viewport.isPositioning.value || viewport.isRestoringPosition.value))
    || props.workspace.status.isClosing.value || props.workspace.status.runtimeState.value.status !== 'ready'),
})

async function focusComposer() {
  if (!composerVisible.value)
    closeNodeDetail()
  await nextTick()
  composerRef.value?.focus()
}

async function beginFollowup(assistantMessageId: string, branchId: string) {
  if (canvasBranchNavigation.isSwitching.value)
    return
  const conversationId = props.workspace.session.activeConversationId.value
  if (conversationId && await props.workspace.execution.beginFollowup({ kind: 'message_followup', conversationId, branchId, assistantMessageId })) {
    canvasBranchNavigation.clear()
    await focusComposer()
  }
}

async function cancelFollowup() {
  props.workspace.execution.cancelFollowup()
  await focusComposer()
}

async function locateFollowup() {
  const target = followup.value
  if (!target)
    return
  if (props.viewMode === 'canvas') {
    const node = props.workspace.tree.data.value?.nodes.find(node => node.messageId === target.assistantMessageId)
    if (node)
      canvasRef.value?.focusNode(node.id)
  }
  else {
    await viewport.revealOutlineMessage(target.assistantMessageId)
  }
}

async function openModelSelector() {
  if (!composerVisible.value)
    closeNodeDetail()
  await nextTick()
  composerRef.value?.openModelSelector()
}

const quoteContextKey = computed(() => [props.workspace.session.activeConversationId.value, props.workspace.session.activeBranchId.value, props.workspace.composer.editorKey.value].join(':'))
const quoteOwnerKey = computed(() => [quoteContextKey.value, props.viewMode, nodeDetail.visible.value, nodeDetail.target.value?.kind === 'question' ? nodeDetail.target.value.messageId : nodeDetail.target.value?.runId].join(':'))
const quoteDisabled = computed(() => isLoading.value || props.workspace.execution.isSending.value || props.workspace.execution.isMutatingBranch.value)
const hasQuestions = computed(() => props.workspace.questions.pending.value.length > 0 || props.workspace.questions.loadError.value)
function openQuestionInChat() {
  const request = props.workspace.questions.selected.value
  if (request && !props.workspace.questions.expandedIds.value.has(request.id))
    props.workspace.questions.toggleExpanded(request.id)
  emit('showChat')
}

const hasNotice = computed(() => (
  !!props.workspace.status.visibleChatBlocker.value
  || !!props.workspace.status.runtimeError.value
))
const quoteNavigation = useChatQuoteNavigation({
  root: pageRef,
  ownerKey: quoteContextKey,
  surfaceKey: quoteOwnerKey,
  language: () => props.workspace.language.value,
  conversationId: () => props.workspace.session.activeConversationId.value,
  viewMode: () => props.viewMode,
  revealMessage: id => viewport.revealMessage(id),
  loadQuote: async (messageId, quoteId) => {
    const conversationId = props.workspace.session.activeConversationId.value
    if (!conversationId)
      return null
    const detail = await props.workspace.context.getNodeDetail({ conversationId, kind: 'question', messageId })
    const item = detail.items.find(item => item.kind === 'message' && item.id === messageId)
    return item?.kind === 'message' ? readBuddyUserMessageContent(item.content)?.userContent.quotes?.find(quote => quote.id === quoteId) ?? null : null
  },
  openSource: async (source) => {
    const node = props.workspace.tree.data.value?.nodes.find(node => source.role === 'user'
      ? node.messageId === source.messageId
      : node.kind === 'answer' && node.attempts.some(attempt => attempt.runId === source.runId))
    if (!node)
      return 'unavailable'
    canvasBranchNavigation.clear()
    emit('showCanvas')
    const current = nodeDetail.target.value
    const alreadyOpen = nodeDetail.visible.value && !nodeDetail.loading.value && !nodeDetail.error.value && (source.role === 'user'
      ? current?.kind === 'question' && current.messageId === source.messageId
      : current?.kind === 'answer' && current.runId === source.runId)
    const ready = alreadyOpen ? undefined : nodeDetail.open(source.role === 'assistant' ? { ...node, runId: source.runId } : node)
    const target = nodeDetail.target.value
    await ready
    await nextTick()
    if (nodeDetail.target.value !== target || !nodeDetail.visible.value || props.viewMode !== 'canvas')
      return 'cancelled'
    canvasRef.value?.focusNode(node.id)
    return nodeDetail.error.value ? 'unavailable' : 'opened'
  },
})

function openCanvasNode(node: LocalConversationTreeNode) {
  nodeDetail.open(node)
  canvasBranchNavigation.select(node)
}

function closeNodeDetail() {
  nodeDetail.close()
  canvasBranchNavigation.clear()
}

async function editNode(node: LocalConversationTreeNode) {
  if (node.kind !== 'question' || !node.messageId)
    return
  canvasBranchNavigation.clear()
  nodeDetail.open(node)
  if (await props.workspace.execution.editUserMessage(node.messageId, node.active ? undefined : node.branchId)) {
    await nextTick()
    composerRef.value?.focus()
  }
}

watch(() => props.workspace.execution.editingMessageId.value, (next, previous) => {
  if (!next && previous && props.workspace.execution.activeRun.value
    && nodeDetail.target.value?.kind === 'question' && nodeDetail.target.value.messageId === previous) {
    nodeDetail.close()
  }
}, { flush: 'post' })

function editDetail() {
  const target = nodeDetail.target.value
  const node = target?.kind === 'question' && props.workspace.tree.data.value?.nodes.find(node => node.messageId === target.messageId)
  if (node)
    void editNode(node)
}

function openDetailArtifact(artifact: LocalArtifact) {
  closeNodeDetail()
  emit('openNodeArtifact', artifact)
}

function openDetailChanges(id: string) {
  const changes = nodeDetail.data.value?.changeSets.find(changes => changes.changeSetId === id)
  closeNodeDetail()
  if (changes)
    emit('openNodeChanges', changes)
  else emit('openChanges', id)
}
</script>

<template>
  <DesktopRuntimePane :loading="isLoading" :language="language" :animate="false">
    <section ref="pageRef" class="desktop-chat-page relative grid min-w-0 min-h-0 flex-1 grid-cols-[minmax(0,_1fr)] grid-rows-[minmax(0,_1fr)_auto] bg-reading text-reading-fg" :class="{ 'is-loading': isLoading, 'is-empty': isEmpty && viewMode !== 'canvas', 'has-node-detail': detailVisible, 'is-question-preview': !composerVisible, 'is-resizing-detail': detailResize.dragging.value }" :style="detailVisible ? { '--conversation-detail-width': `${detailResize.width.value}px` } : undefined" :data-view-mode="viewMode" data-theme-surface="layout">
      <main class="desktop-chat-page__content [grid-area:content] flex min-w-0 min-h-0 flex-1 flex-col overflow-hidden">
        <DesktopConversationCanvas
          v-if="canvasVisited"
          v-show="viewMode === 'canvas'"
          ref="canvasRef"
          :active="active && viewMode === 'canvas'"
          :fork-allowed="workspace.execution.canForkBranch.value && !canvasBranchNavigation.isSwitching.value"
          :workspace="workspace"
          :selected-node-id="selectedNodeId"
          @focus-composer="focusComposer"
          @open-node="openCanvasNode"
          @open-quote="quoteNavigation.locateStored"
          @edit-node="editNode"
          @open-node-artifact="closeNodeDetail(); emit('openNodeArtifact', $event)"
        />
        <WorkbenchSlot v-if="viewMode !== 'canvas' && isEmpty && !isLoading && workspace.welcomeEnabled.value" target="task.welcome">
          <DesktopChatWelcome
            :language="language"
            :variant="welcomeVariant"
            :greeting-enabled="workspace.welcomeGreetingEnabled.value"
          />
        </WorkbenchSlot>

        <DesktopChatTranscript
          v-else-if="viewMode !== 'canvas' && transcriptBindings"
          ref="messageList"
          v-bind="transcriptBindings"
          :stopping-run-id="workspace.execution.stoppingRunId.value"
          :followup-message-id="followup?.assistantMessageId"
          class="desktop-chat-page__messages"
          @retry-question="workspace.questions.retry"
          @activate-branch="workspace.transcript.activateBranch"
          @content-resize="viewport.handleContentResize"
          @edit-user-message="workspace.execution.editUserMessage"
          @open-artifact="emit('openArtifact', $event)"
          @open-changes="emit('openChanges', $event)"
          @reader-layout-intent="viewport.handleReaderLayoutIntent"
          @reader-scroll-intent="viewport.handleReaderScrollIntent"
          @regenerate-assistant="regenerateAssistant"
          @followup-assistant="beginFollowup"
          @return-to-latest="viewport.returnToLatest"
          @select-outline-message="viewport.revealOutlineMessage"
          @scroll="(metrics, options) => viewport.handleScroll(metrics, options)"
        />
      </main>

      <div
        v-if="detailVisible" class="desktop-chat-page__detail-resizer relative col-[2] row-[1_/_-1] justify-self-start w-[1px] z-4 cursor-col-resize" role="separator" tabindex="0" aria-orientation="vertical"
        :aria-label="t('desktop.canvas.resizeDetail')" :aria-valuenow="Math.round(detailResize.width.value)"
        :aria-valuemin="Math.round(detailResize.minimum.value)" :aria-valuemax="Math.round(detailResize.maximum.value)"
        data-testid="canvas-detail-resizer" @pointerdown="detailResize.begin" @keydown="detailResize.keydown"
      />
      <aside v-if="detailVisible && nodeDetail.target.value" class="desktop-chat-page__node-detail flex flex-col [grid-area:detail] min-w-0 min-h-0 border-l-1 border-l-solid border-l-border overflow-hidden" data-testid="canvas-detail-pane">
        <ConversationNodeDetail
          :target="nodeDetail.target.value" :rows="nodeDetail.rows.value" :language="language"
          :stopping-run-id="workspace.execution.stoppingRunId.value"
          :loading="nodeDetail.loading.value" :error="nodeDetail.error.value"
          :can-edit="workspace.execution.canMutateBranch.value" :editing="editingQuestion"
          @close="closeNodeDetail" @reload="nodeDetail.refresh"
          @edit="editDetail"
          @open-artifact="openDetailArtifact" @open-changes="openDetailChanges"
        />
        <div
          v-if="canvasBranchNavigation.status.value && (!followup || canvasBranchNavigation.isSwitching.value)"
          class="desktop-chat-page__branch-notice flex flex-none items-center justify-between gap-3 border-t border-t-solid border-t-border px-4 py-2.5 text-xs text-muted"
          :data-state="canvasBranchNavigation.status.value.state"
        >
          <span role="status">
            {{ canvasBranchNavigation.status.value.state === 'pending' ? t('desktop.canvas.switchingBranch') : t('desktop.canvas.branchSwitchFailed') }}
          </span>
          <button
            v-if="canvasBranchNavigation.status.value.state === 'failed'"
            type="button"
            class="flex-none cursor-pointer border border-solid border-border rounded-md bg-surface px-2 py-1 text-accent"
            @click="canvasBranchNavigation.retry"
          >
            {{ t('desktop.canvas.retryBranchSwitch') }}
          </button>
        </div>
      </aside>

      <footer v-show="composerVisible" class="desktop-chat-page__composer-dock [grid-area:composer] relative z-2 min-w-0 flex-none pt-0 pr-[var(--buddy-chat-inline-gutter)] pb-4 pl-[var(--buddy-chat-inline-gutter)]" :data-composer-placement="composerVisible ? detailVisible ? 'detail' : 'bottom' : 'hidden'">
        <div class="grid grid-cols-[minmax(0,_1fr)] min-w-0 w-[min(100%,_var(--buddy-chat-reading-width))] gap-[0.55rem] my-0 mx-auto">
          <DesktopTaskNotices
            :change-recovery="workspace.changeRecovery"
            :execution="workspace.execution"
            :language="language"
            :restoration="workspace.restoration"
            :status="workspace.status"
            @focus-composer="focusComposer"
            @open-settings="emit('openSettings', $event)"
            @select-model="openModelSelector"
          />
          <DesktopFollowupContext
            v-if="followup"
            :language="language"
            :preview="followupPreview"
            :disabled="workspace.execution.isSending.value"
            @cancel="cancelFollowup"
            @locate="locateFollowup"
          />
          <div class="desktop-chat-page__composer-wrapper relative w-full min-w-0">
            <DesktopTaskComposer
              ref="composerRef"
              :composer="workspace.composer"
              :inline-materials="(isEmpty && viewMode !== 'canvas') || hasQuestions"
              :welcome-layout="isEmpty && viewMode !== 'canvas' && workspace.welcomeEnabled.value"
              :skill-scope-id="workspace.session.spaceId.value"
              :focus-ready="active && composerVisible && !isLoading && workspace.status.runtimeState.value.status === 'ready'"
              :submission-allowed="canvasSubmissionAllowed"
              :execution="workspace.execution"
              :language="language"
            >
              <template v-if="hasQuestions" #accessory>
                <BuddyUserQuestions class="mb-[0.55rem] max-h-[min(50cqh,calc(100cqh_-_12rem))]" :controller="workspace.questions" :language="language" :compact="viewMode === 'canvas'" @open="openQuestionInChat" />
              </template>
              <template #decoration>
                <DesktopWelcomeCompanion
                  v-if="isEmpty && viewMode !== 'canvas' && workspace.welcomeEnabled.value && workspace.welcomeCompanionEnabled.value && !hasNotice"
                  :image="workspace.welcomeCompanionImage.value"
                />
              </template>
              <template #leadingContext>
                <slot name="composerLeadingContext" />
              </template>
            </DesktopTaskComposer>
          </div>
        </div>
      </footer>
      <ChatSelectionQuoteMenu
        :root="pageRef" :language="language" :owner-key="quoteOwnerKey" :disabled="quoteDisabled"
        :add-quote="quote => composerRef?.quote(quote) ?? 'unavailable'" @accepted="focusComposer"
      />
      <div v-if="detailResize.dragging.value" class="absolute inset-0 z-3 cursor-col-resize" />
    </section>
  </DesktopRuntimePane>
</template>

<style scoped lang="scss">
.desktop-chat-page :deep(::highlight(buddy-message-quote)) {
  background-color: var(--buddy-accent-solid);
  color: var(--buddy-text-on-accent);
  text-decoration: underline;
}

.desktop-chat-page {
  grid-template-areas: 'content' 'composer';
  container: desktop-chat-page / inline-size;
}

.desktop-chat-page.is-loading {
  visibility: hidden;
}

.desktop-chat-page.is-empty {
  display: flex;
  flex-direction: column;
  justify-content: center;
  align-items: center;
  padding: 1.5rem 0 4.5rem;
  box-sizing: border-box;

  .desktop-chat-page__content {
    flex: none;
    width: 100%;
    overflow: visible;
  }

  .desktop-chat-page__composer-dock {
    flex: none;
    width: 100%;
    padding-top: 0.5rem;
    padding-bottom: 0;
  }
}

.desktop-chat-page__messages {
  min-height: 0;
  flex: 1;
}

.desktop-chat-page.has-node-detail {
  grid-template-columns: minmax(0, 1fr) var(--conversation-detail-width);
  grid-template-areas: 'content detail' 'content composer';
}

.desktop-chat-page.is-question-preview { grid-template-rows: minmax(0, 1fr); grid-template-areas: 'content detail'; }
.desktop-chat-page__node-detail :deep(.conversation-node-detail) { height: auto; min-height: 0; flex: 1; }
.desktop-chat-page__branch-notice[data-state='failed'] { color: var(--buddy-status-danger-text); }
.desktop-chat-page__branch-notice button:focus-visible { outline: 2px solid var(--buddy-focus-ring); }

.desktop-chat-page__detail-resizer { touch-action: none; }
.desktop-chat-page__detail-resizer::before { position: absolute; content: ''; inset: 0 -4px; }
.desktop-chat-page__detail-resizer:hover, .desktop-chat-page__detail-resizer:focus-visible, .is-resizing-detail .desktop-chat-page__detail-resizer { background: var(--buddy-focus-ring); outline: none; }
.desktop-chat-page.is-resizing-detail { user-select: none; }

.has-node-detail .desktop-chat-page__composer-dock {
  border-left: 1px solid var(--buddy-border-subtle);
  padding: 8px 12px 12px;
}

@container task-pane (max-height: 620px) {
  .desktop-chat-page {
    --desktop-chat-composer-editor-max-height: calc(35cqh - 5rem);
  }

  .desktop-chat-page.is-empty {
    padding-bottom: 2rem;
  }
}
</style>
