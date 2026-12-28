<script setup lang="ts">
import type { LocalArtifact } from '@buddy-shared/artifacts/artifactApi'
import type { LocalConversationTimelineItem } from '@buddy-shared/conversation/conversationApi'
import type { LocalConversationTreeNode } from '@buddy-shared/conversation/conversationTree'
import type { BuddyChatMessageListHandle } from '../transcript/chatMessageViewport'
import type { ChatWorkspaceEmits, ChatWorkspaceProps } from './typing'
import { isBuddyMessageQuote, readBuddyUserMessageContent } from '@buddy-shared/conversation/buddyUserContent'
import { conversationTreePreview } from '@buddy-shared/conversation/conversationTreePreview'
import { useElementSize, useEventListener } from '@vueuse/core'
import { computed, defineAsyncComponent, nextTick, onScopeDispose, shallowRef, useTemplateRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopRuntimePane from '@/platform/runtime/DesktopRuntimePane.vue'
import WorkbenchSlot from '@/shared/ui/contributions/WorkbenchSlot.vue'
import ResourceSelectionQuoteMenu from '@/shared/ui/selection/ResourceSelectionQuoteMenu.vue'
import { useResourceSelectionQuote } from '@/shared/ui/selection/useResourceSelectionQuote'
import { useSelectionReferences } from '@/shared/ui/selection/workbenchSelectionReferences'
import { getChatMessageDisplayText } from '../../model/transcript/chatMessageContent'
import { useConversationNodeDetail } from '../../state/conversations/useConversationNodeDetail'
import { provideExecutionTree } from '../../state/runs/chatExecutionContext'
import ConversationNodeDetail from '../canvas/ConversationNodeDetail.vue'
import { useConversationDetailResize } from '../canvas/useConversationDetailResize'
import { readChatQuoteSelection } from '../quotes/chatQuoteSelection'
import { useChatQuoteNavigation } from '../quotes/useChatQuoteNavigation'
import { useTaskResultRead } from '../task-index/useTaskResultRead'
import { useProvideChatActorMention } from '../transcript/chatActorMentionContext'
import { provideChatBuddyIdentity } from '../transcript/chatBuddyIdentity'
import DesktopChatTranscript from '../transcript/DesktopChatTranscript.vue'
import DesktopChatWelcome from '../welcome/DesktopChatWelcome.vue'
import DesktopWelcomeCompanion from '../welcome/DesktopWelcomeCompanion.vue'
import { onChatFindRequest } from './chatFindRequest'
import DesktopChatFindBar from './DesktopChatFindBar.vue'
import DesktopChatPageFrame from './DesktopChatPageFrame.vue'
import DesktopDraftRestorationNotice from './DesktopDraftRestorationNotice.vue'
import DesktopFollowupContext from './DesktopFollowupContext.vue'
import DesktopTaskComposer from './DesktopTaskComposer.vue'
import DesktopTaskInteractions from './DesktopTaskInteractions.vue'
import DesktopTaskNotices from './DesktopTaskNotices.vue'
import { useChatTranscriptFind } from './useChatTranscriptFind'
import { useChatWorkspace } from './useChatWorkspace'

const props = withDefaults(defineProps<ChatWorkspaceProps & { paneHeight: number }>(), { active: true })
const emit = defineEmits<ChatWorkspaceEmits>()
defineSlots<{
  connectionNotice?: () => unknown
  composerLeadingContext?: () => unknown
}>()
const paneHeightStyle = computed(() => ({ '--task-pane-height': `${props.paneHeight}px` }))
const executionTree = provideExecutionTree(props.workspace.executionTree, props.workspace.transcript.loadActivityDetail)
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
const detailVisible = computed(() => props.viewMode === 'canvas' && nodeDetail.visible.value)
const selectedNode = computed(() => {
  const target = detailVisible.value ? nodeDetail.target.value : null
  return props.workspace.tree.data.value?.nodes.find(node => target?.kind === 'question'
    ? node.kind === 'question' && node.messageId === target.messageId
    : target?.kind === 'answer' && node.kind === 'answer' && node.attempts.some(attempt => attempt.runId === target.runId)) ?? null
})
const foreignDetail = computed(() => detailVisible.value && selectedNode.value !== null && selectedNode.value.branchId !== props.workspace.session.activeBranchId.value)
const canvasFloatingDock = computed(() => props.viewMode === 'canvas' && (!detailVisible.value || foreignDetail.value))
const page = useTemplateRef<InstanceType<typeof DesktopChatPageFrame>>('page')
const pageRef = computed(() => page.value?.element ?? null)
const composerDockRef = useTemplateRef<HTMLElement>('composerDockRef')
const { height: composerDockHeight } = useElementSize(composerDockRef, undefined, { box: 'border-box' })
const detailResize = useConversationDetailResize(pageRef, detailVisible)
const editingQuestion = computed(() => nodeDetail.target.value?.kind === 'question'
  && props.workspace.execution.editingMessageId.value === nodeDetail.target.value.messageId)
const composerVisible = computed(() => !props.workspace.session.activeConversation.value?.archivedAt && (!detailVisible.value || nodeDetail.target.value?.kind === 'answer' || editingQuestion.value))
const followup = computed(() => {
  const target = props.workspace.composer.target.value
  return target.kind === 'message_followup' ? target : null
})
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
  if (value === 'canvas')
    canvasVisited.value = true
  else nodeDetail.close()
}, { immediate: true })
const messageList = useTemplateRef<BuddyChatMessageListHandle>('messageList')
const { isEmpty, isLoading, language, regenerateAssistant, transcriptBindings, viewport, welcomeVariant } = useChatWorkspace(props, messageList)
const findBar = useTemplateRef<InstanceType<typeof DesktopChatFindBar>>('findBar')
const transcriptFind = useChatTranscriptFind(
  computed(() => props.workspace.transcript.timelineItems.value),
  messageId => viewport.revealOutlineMessage(messageId),
)
const findActiveMessageId = computed(() => transcriptFind.opened.value
  ? transcriptFind.matches.value[transcriptFind.activeIndex.value]?.messageId ?? null
  : null)
onScopeDispose(onChatFindRequest(() => {
  if (!props.active || props.viewMode === 'canvas' || isLoading.value || isEmpty.value)
    return
  transcriptFind.open()
  void nextTick(() => findBar.value?.focus())
}))
watch(() => [props.active, props.viewMode, isEmpty.value] as const, ([active, mode, empty]) => {
  if (!active || mode === 'canvas' || empty)
    transcriptFind.close()
})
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
  branchId: computed(() => props.workspace.session.activeBranchId.value),
  resultIntent: computed(() => props.resultIntent ?? null),
  unseenRunIds: computed(() => props.unseenRunIds),
  conversationId: computed(() => props.workspace.session.activeConversationId.value),
  marks: () => props.workspace.marks,
  disabled: computed(() => !props.active || isLoading.value || (!!props.resultIntent && props.viewMode === 'canvas')
    || (!!props.resultIntent?.location?.viewId && props.resultIntent.location.viewId !== props.viewId)
    || (props.viewMode !== 'canvas' && (viewport.isPositioning.value || viewport.isRestoringPosition.value))
    || props.workspace.status.isClosing.value || props.workspace.status.runtimeState.value.status !== 'ready'),
})

const freshDraft = computed(() => props.workspace.restoration.freshDraft?.value === true)
watch(composerRef, (composer) => {
  if (composer && freshDraft.value && props.active && composerVisible.value)
    composer.focus()
}, { flush: 'post', once: true })

async function focusComposer() {
  if (!composerVisible.value)
    nodeDetail.close()
  await nextTick()
  composerRef.value?.focus()
}

async function beginFollowup(assistantMessageId: string, branchId: string) {
  const conversationId = props.workspace.session.activeConversationId.value
  if (conversationId && await props.workspace.execution.beginFollowup({ kind: 'message_followup', conversationId, branchId, assistantMessageId }))
    await focusComposer()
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
    nodeDetail.close()
  await nextTick()
  composerRef.value?.openModelSelector()
}

const quoteContextKey = computed(() => [props.workspace.session.activeConversationId.value, props.workspace.session.activeBranchId.value, props.workspace.composer.editorKey.value].join(':'))
const quoteOwnerKey = computed(() => [quoteContextKey.value, props.viewMode, nodeDetail.visible.value, nodeDetail.target.value?.kind === 'question' ? nodeDetail.target.value.messageId : nodeDetail.target.value?.runId].join(':'))
const selectionReferences = useSelectionReferences()
const selectionQuote = useResourceSelectionQuote({
  viewId: () => props.viewId ?? '',
  ownerKey: () => quoteOwnerKey.value,
  visible: () => props.active && !isLoading.value && !!props.viewId,
  language: () => language.value,
  deliver: (request, targetId) => {
    if (targetId !== props.viewId || !isBuddyMessageQuote(request.quote))
      return undefined
    if (!selectionReferences?.canAdd(request, targetId))
      return 'unavailable'
    return composerRef.value?.quote(request.quote) ?? 'unavailable'
  },
  notifyAdded: targetId => targetId !== props.viewId,
  onAccepted: (targetId) => {
    pageRef.value?.ownerDocument.getSelection()?.removeAllRanges()
    if (targetId === props.viewId)
      void focusComposer()
  },
})
useEventListener(pageRef, 'contextmenu', (event: MouseEvent) => {
  selectionQuote.close()
  if (!pageRef.value || !props.viewId || isLoading.value || !selectionReferences?.targets().length)
    return
  const selection = pageRef.value.ownerDocument.getSelection()
  const selected = readChatQuoteSelection(pageRef.value, selection)
  if (!selected || !selected.body.contains(event.target as Node | null))
    return
  const rect = selection!.getRangeAt(0).getBoundingClientRect()
  const show = selectionQuote.prepare(selected.quote, event.clientX || rect.left, event.clientY || rect.bottom, 'menu')
  if (show) {
    event.preventDefault()
    show()
  }
}, { capture: true })
useEventListener(pageRef, 'scroll', selectionQuote.close, { capture: true, passive: true })
const hasInteractions = computed(() => !props.workspace.session.activeConversation.value?.archivedAt && !followup.value && (
  props.workspace.questions.pending.value.length > 0 || props.workspace.questions.loadError.value || props.workspace.execution.approvalViews.value.length > 0
))
const dockVisible = computed(() => composerVisible.value || hasInteractions.value)
const canvasBottomInset = computed(() => canvasFloatingDock.value && dockVisible.value ? Math.round(composerDockHeight.value) : 0)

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
  locateExternal: quote => selectionReferences?.locateMessage(quote) ?? Promise.resolve(false),
})
watch(() => props.viewId, (viewId, _, onCleanup) => {
  if (!viewId || !selectionReferences)
    return
  onCleanup(selectionReferences.registerMessageReveal(viewId, async (quote, current) => {
    return await quoteNavigation.revealLocal(quote, current) === 'located'
  }))
}, { immediate: true, flush: 'sync' })

async function editNode(node: LocalConversationTreeNode) {
  if (node.kind !== 'question' || !node.messageId)
    return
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
  emit('openNodeArtifact', artifact)
}

function openDetailChanges(id: string) {
  const changes = nodeDetail.data.value?.changeSets.find(changes => changes.changeSetId === id)
  if (changes)
    emit('openNodeChanges', changes)
  else emit('openChanges', id)
}
</script>

<template>
  <DesktopRuntimePane :loading="isLoading" :language="language" :animate="false">
    <DesktopChatPageFrame ref="page" :class="{ 'is-loading': isLoading, 'is-empty': isEmpty && viewMode !== 'canvas', 'has-node-detail': detailVisible, 'is-foreign-detail': foreignDetail, 'is-canvas-floating-dock': canvasFloatingDock, 'is-detail-only': detailVisible && !dockVisible, 'is-resizing-detail': detailResize.dragging.value }" :style="detailVisible ? { '--conversation-detail-width': `${detailResize.width.value}px` } : undefined" :data-view-mode="viewMode">
      <template #content>
        <DesktopChatFindBar
          ref="findBar"
          :language="language"
          :opened="transcriptFind.opened.value"
          :query="transcriptFind.query.value"
          :active="transcriptFind.activeIndex.value"
          :matches="transcriptFind.matches.value.length"
          @close="transcriptFind.close()"
          @search="transcriptFind.search"
          @next="transcriptFind.next"
          @previous="transcriptFind.previous"
        />
        <DesktopConversationCanvas
          v-if="canvasVisited"
          v-show="viewMode === 'canvas'"
          ref="canvasRef"
          :active="active && viewMode === 'canvas'"
          :workspace="workspace"
          :selected-node-id="selectedNode?.id ?? null"
          :bottom-inset="canvasBottomInset"
          @focus-composer="focusComposer"
          @open-node="nodeDetail.open"
          @open-quote="quoteNavigation.locateStored"
          @edit-node="editNode"
          @open-node-artifact="emit('openNodeArtifact', $event)"
        />
        <WorkbenchSlot v-if="viewMode !== 'canvas' && isEmpty && !isLoading && workspace.welcomeEnabled.value" target="task.welcome">
          <DesktopChatWelcome
            :style="paneHeightStyle"
            :language="language"
            :variant="welcomeVariant"
            :greeting-enabled="workspace.welcomeGreetingEnabled.value"
          />
        </WorkbenchSlot>

        <DesktopChatTranscript
          v-else-if="viewMode !== 'canvas' && transcriptBindings"
          ref="messageList"
          v-bind="transcriptBindings"
          :find-active-message-id="findActiveMessageId"
          :find-query="transcriptFind.opened.value ? transcriptFind.query.value : ''"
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
      </template>

      <div
        v-if="detailVisible" class="desktop-chat-page__detail-resizer relative col-[2] row-[1_/_-1] justify-self-start w-[1px] z-4 cursor-col-resize" role="separator" tabindex="0" aria-orientation="vertical"
        :aria-label="t('desktop.canvas.resizeDetail')" :aria-valuenow="Math.round(detailResize.width.value)"
        :aria-valuemin="Math.round(detailResize.minimum.value)" :aria-valuemax="Math.round(detailResize.maximum.value)"
        data-testid="canvas-detail-resizer" @pointerdown="detailResize.begin" @keydown="detailResize.keydown"
      />
      <aside v-if="detailVisible && nodeDetail.target.value" class="[grid-area:detail] min-w-0 min-h-0 border-l-1 border-l-solid border-l-border overflow-hidden" data-testid="canvas-detail-pane">
        <ConversationNodeDetail
          :target="nodeDetail.target.value" :rows="nodeDetail.rows.value" :language="language"
          :stopping-run-id="workspace.execution.stoppingRunId.value"
          :loading="nodeDetail.loading.value" :error="nodeDetail.error.value"
          :can-edit="workspace.execution.canMutateBranch.value" :editing="editingQuestion"
          @close="nodeDetail.close" @reload="nodeDetail.refresh"
          @edit="editDetail"
          @open-artifact="openDetailArtifact" @open-changes="openDetailChanges"
        />
      </aside>

      <footer v-show="dockVisible" ref="composerDockRef" :style="paneHeightStyle" class="desktop-chat-page__composer-dock [grid-area:composer] relative z-2 min-w-0 flex-none pt-0 pr-[var(--buddy-chat-inline-gutter)] pb-4 pl-[var(--buddy-chat-inline-gutter)]" :data-composer-placement="composerVisible ? detailVisible && !foreignDetail ? 'detail' : 'bottom' : 'hidden'">
        <div class="desktop-chat-page__composer-stack grid grid-cols-[minmax(0,_1fr)] min-w-0 w-[min(100%,_var(--buddy-chat-reading-width))] gap-[0.55rem] my-0 mx-auto">
          <DesktopTaskNotices
            v-if="composerVisible"
            :execution="workspace.execution"
            :language="language"
            :status="workspace.status"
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
          <slot name="connectionNotice" />
          <DesktopTaskInteractions
            v-if="hasInteractions" :execution="workspace.execution" :questions="workspace.questions"
            :language="language" :initially-collapsed="viewMode === 'canvas'"
          />
          <div v-show="composerVisible" class="desktop-chat-page__composer-wrapper relative w-full min-w-0">
            <DesktopTaskComposer
              v-if="workspace.restoration.state.value === 'ready' || (freshDraft && workspace.restoration.state.value === 'restoring')"
              ref="composerRef"
              :workspace-unavailable="workspaceUnavailable"
              :check-workspace="checkWorkspace"
              :composer="workspace.composer"
              :inline-materials="(isEmpty && viewMode !== 'canvas') || hasInteractions"
              :welcome-layout="isEmpty && viewMode !== 'canvas' && workspace.welcomeEnabled.value"
              :skill-scope-id="workspace.session.spaceId.value"
              :focus-ready="active && composerVisible && !isLoading && workspace.status.runtimeState.value.status === 'ready'"
              :execution="workspace.execution"
              :language="language"
            >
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
            <DesktopDraftRestorationNotice v-if="composerVisible" :language="language" :restoration="workspace.restoration" @resolved="focusComposer" />
          </div>
        </div>
      </footer>
      <ResourceSelectionQuoteMenu v-if="selectionQuote.enabled" :selection="selectionQuote" :language="language" />
      <div v-if="detailResize.dragging.value" class="absolute inset-0 z-3 cursor-col-resize" />
    </DesktopChatPageFrame>
  </DesktopRuntimePane>
</template>

<style scoped lang="scss">
.desktop-chat-page :deep(::highlight(buddy-message-quote)) {
  background-color: var(--buddy-accent-solid);
  color: var(--buddy-text-on-accent);
  text-decoration: underline;
}

:global(::highlight(chat-find-match)) {
  background-color: color-mix(in srgb, var(--buddy-status-warning-solid) 42%, transparent);
  color: inherit;
}

:global(::highlight(chat-find-active)) {
  background-color: var(--buddy-accent-solid);
  color: var(--buddy-text-on-accent);
  text-decoration: underline;
}

.desktop-chat-page.is-loading {
  visibility: hidden;
}

.desktop-chat-page.is-empty {
  display: flex;
  flex-direction: column;
  justify-content: safe center;
  align-items: center;
  padding: 1.5rem 0 4.5rem;
  box-sizing: border-box;

  :deep(.desktop-chat-page__content) {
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

.desktop-chat-page.has-node-detail {
  grid-template-columns: minmax(0, 1fr) var(--conversation-detail-width);
  grid-template-areas: 'content detail' 'content composer';
}

.desktop-chat-page.is-canvas-floating-dock {
  grid-template-rows: minmax(0, 1fr);
  grid-template-areas: 'content';
}

.desktop-chat-page.is-canvas-floating-dock.has-node-detail {
  grid-template-areas: 'content detail';
}

.desktop-chat-page.is-canvas-floating-dock .desktop-chat-page__composer-dock {
  grid-area: content;
  align-self: end;
  background: transparent;
  pointer-events: none;
}

.desktop-chat-page.is-canvas-floating-dock .desktop-chat-page__composer-stack > * {
  pointer-events: auto;
}

.desktop-chat-page.is-canvas-floating-dock .desktop-chat-page__composer-wrapper {
  pointer-events: none;
}

.desktop-chat-page.is-canvas-floating-dock .desktop-chat-page__composer-wrapper :deep(.chat-message-queue),
.desktop-chat-page.is-canvas-floating-dock .desktop-chat-page__composer-wrapper :deep(.desktop-chat-composer__accessory),
.desktop-chat-page.is-canvas-floating-dock .desktop-chat-page__composer-wrapper :deep(.desktop-chat-composer__materials:not(.is-floating)),
.desktop-chat-page.is-canvas-floating-dock .desktop-chat-page__composer-wrapper :deep(.desktop-chat-composer) {
  pointer-events: auto;
}

.desktop-chat-page.is-canvas-floating-dock .desktop-chat-page__composer-wrapper :deep(.desktop-chat-composer) {
  box-shadow: var(--buddy-shadow-overlay);
}

.desktop-chat-page.is-canvas-floating-dock .desktop-chat-page__composer-wrapper :deep(.desktop-chat-composer__footer) {
  width: fit-content;
  max-width: 100%;
  margin-inline: auto;
  text-shadow: 0 0 8px var(--buddy-surface-base), 0 0 4px var(--buddy-surface-base);
  pointer-events: auto;
}

.desktop-chat-page.is-canvas-floating-dock .desktop-chat-page__composer-stack :deep(.desktop-followup-context) {
  background:
    linear-gradient(var(--buddy-accent-surface-subtle), var(--buddy-accent-surface-subtle)),
    var(--buddy-surface-raised);
  box-shadow: var(--buddy-shadow-soft);
}

.desktop-chat-page.is-canvas-floating-dock .desktop-chat-page__composer-stack :deep(.desktop-chat-page__editing) {
  background:
    linear-gradient(var(--buddy-accent-surface), var(--buddy-accent-surface)),
    var(--buddy-surface-raised);
  box-shadow: var(--buddy-shadow-soft);
}

.desktop-chat-page.is-canvas-floating-dock .desktop-chat-page__composer-stack :deep(.desktop-approval-card),
.desktop-chat-page.is-canvas-floating-dock .desktop-chat-page__composer-stack :deep(.buddy-user-question-card),
.desktop-chat-page.is-canvas-floating-dock .desktop-chat-page__composer-stack :deep(.desktop-chat-page__alert),
.desktop-chat-page.is-canvas-floating-dock .desktop-chat-page__composer-wrapper :deep(.chat-message-queue) {
  box-shadow: var(--buddy-shadow-soft);
}

.desktop-chat-page.is-detail-only {
  grid-template-rows: minmax(0, 1fr);
  grid-template-areas: 'content detail';
}

.desktop-chat-page__detail-resizer {
  touch-action: none;
}

.desktop-chat-page__detail-resizer::before {
  position: absolute;
  content: '';
  inset: 0 -4px;
}

.desktop-chat-page__detail-resizer:hover,
.desktop-chat-page__detail-resizer:focus-visible,
.is-resizing-detail .desktop-chat-page__detail-resizer {
  background: var(--buddy-focus-ring);
  outline: none;
}

.desktop-chat-page.is-resizing-detail {
  user-select: none;
}

.has-node-detail:not(.is-foreign-detail) .desktop-chat-page__composer-dock {
  border-left: 1px solid var(--buddy-border-subtle);
  background: var(--buddy-surface-base);
  padding: 8px 12px 12px;
}

@container task-pane style(--task-pane-short: 1) {
  .desktop-chat-page__composer-dock {
    --desktop-chat-composer-editor-max-height: calc(var(--task-pane-height) * 0.35 - 5rem);
  }

  .desktop-chat-page.is-empty {
    padding-bottom: 2rem;
  }
}
</style>
