<script setup lang="ts">
import type { ChatAgentActivityGroup, ChatAgentActivitySummary } from '../../model/transcript/chatAgentActivities'
import type { ChatAgentToolNode } from '../../model/transcript/chatAgentTurn'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { ChevronRight20Regular, ChevronUp20Regular, Thinking20Regular } from '@vicons/fluent'
import { computed, nextTick, shallowRef, useId, useTemplateRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import { presentChatActivityLayout } from '../../model/transcript/chatActivityLayout'
import { summarizeChatActivity, summarizeChatActivityCounts } from '../../model/transcript/chatActivitySummary'
import { canExpandChatTool, isChatToolActive, isChatToolIssue } from '../../model/transcript/chatToolDisplay'
import { useExecutionTree } from '../../state/runs/chatExecutionContext'
import BuddyChatActivitySpinner from './BuddyChatActivitySpinner.vue'
import BuddyChatDisclosure from './BuddyChatDisclosure.vue'
import BuddyChatReasoningRow from './BuddyChatReasoningRow.vue'
import BuddyChatShimmerText from './BuddyChatShimmerText.vue'
import BuddyChatToolDetails from './BuddyChatToolDetails.vue'
import BuddyChatToolIcon from './BuddyChatToolIcon.vue'
import BuddyChatToolRow from './BuddyChatToolRow.vue'
import { tryUseChatContent } from './chatContentContext'
import { useChatTranscriptValue } from './chatTranscriptPresentation'

const props = defineProps<{
  awaitingOutput?: boolean
  group: ChatAgentActivitySummary & { nodes?: ChatAgentActivityGroup['nodes'] }
  language: BuddyLocale
  openEntries?: ReadonlyMap<string, boolean>
  hideLiveStatus?: boolean
}>()
const emit = defineEmits<{ toggleEntry: [id: string], openEntry: [id: string] }>()
const { t } = useBuddyI18n(() => props.language)
const actions = tryUseChatContent()
const execution = useExecutionTree()
const open = useChatTranscriptValue(() => `activity-group:${props.group.id}:open`, false)
const highlightedIssue = shallowRef<string | null>(null)
const content = useTemplateRef<HTMLDivElement>('content')
const header = useTemplateRef<HTMLButtonElement>('header')
const bodyId = useId()
const active = computed(() => !props.group.closed && !props.hideLiveStatus && (props.group.status === 'running' || props.group.status === 'preparing'))
const stateLabel = computed(() => {
  if (props.group.status === 'interrupted')
    return t('desktop.chat.processToolInterrupted')
  if (props.hideLiveStatus || props.group.closed)
    return ''
  switch (props.group.status) {
    case 'tool_input_generating': return t('desktop.chat.progressGeneratingInput')
    case 'tool_input_ready': return t('desktop.chat.progressInputReady')
    case 'running': return t('desktop.chat.processToolRunning')
    case 'preparing': return t('desktop.chat.processToolPreparing')
    case 'resource': return t('desktop.chat.processToolResourceWaiting')
    case 'queued': return t('desktop.chat.processToolQueued')
    default: return ''
  }
})
const nodes = computed(() => props.group.nodes ?? [])
const reasoningSummaryOnly = computed(() => !props.group.nodes && !props.group.toolCount && props.group.reasoningCount > 0)
const singleTool = computed(() => nodes.value.length === 1 && nodes.value[0]?.kind === 'tool')
const singleReasoning = computed(() => nodes.value.length > 0 && nodes.value.every(node => node.kind === 'reasoning'))
const showAll = computed(() => open.value || singleTool.value || singleReasoning.value)
const layout = computed(() => {
  if (showAll.value)
    return presentChatActivityLayout(nodes.value)
  const entries = nodes.value.filter((node): node is ChatAgentToolNode =>
    node.kind === 'tool' && !!node.toolCallId && isChatToolActive(node) && (props.awaitingOutput || node.progressPlacement === 'inline'))
  return { entries, compact: null }
})
const showBottomCollapse = computed(() => layout.value.entries.filter(entry => entry.kind !== 'tool-details').length > 8)
const issues = computed(() => nodes.value.filter(node => node.kind === 'tool' && isChatToolIssue(node)))
const fullSummary = computed(() => summarizeChatActivityCounts(props.group, props.language, Infinity))
const summary = computed(() => summarizeChatActivity(props.group, props.language))

function isEntryOpen(id: string) {
  return showAll.value && props.openEntries?.get(id) === true
}

watch(() => layout.value.entries.filter(entry => entry.kind !== 'tool-details' && isEntryOpen(entry.id)), (entries, _, onCleanup) => {
  let current = true
  onCleanup(() => current = false)
  for (const entry of entries) {
    if (entry.kind === 'tool-details' || !entry.deferred || !execution)
      continue
    void execution.loadActivityDetail(entry.deferred).catch(() => {
      if (current && isEntryOpen(entry.id))
        toggleEntry(entry.id)
    })
  }
}, { immediate: true })

function toggleEntry(id: string) {
  highlightedIssue.value = null
  if (singleTool.value || singleReasoning.value) {
    open.value = props.openEntries?.get(id) !== true
  }
  else if (!open.value) {
    open.value = true
    emit('openEntry', id)
    return
  }
  emit('toggleEntry', id)
}

async function revealNextIssue() {
  const index = issues.value.findIndex(node => node.id === highlightedIssue.value)
  const node = issues.value[(index + 1) % issues.value.length]
  if (node)
    await revealActivity(node.id)
}

async function revealActivity(nodeId: string) {
  const node = nodes.value.find(node => node.id === nodeId)
  if (node?.kind !== 'tool')
    return
  highlightedIssue.value = node.id
  open.value = true
  emit('openEntry', node.id)
  await nextTick()
  if (!open.value || highlightedIssue.value !== node.id)
    return
  const row = [...(content.value?.querySelectorAll<HTMLElement>('[data-activity-node-id]') ?? [])]
    .find(element => element.dataset.activityNodeId === node.id)
  const target = row?.querySelector<HTMLButtonElement>('button:not(:disabled)') ?? row
  target?.focus({ preventScroll: true })
  target?.scrollIntoView({ block: 'center', behavior: 'instant' })
}

function collapseFromBottom() {
  header.value?.focus({ preventScroll: true })
  header.value?.scrollIntoView({ block: 'nearest', behavior: 'instant' })
  open.value = false
}
</script>

<template>
  <section
    class="buddy-chat-activity-group min-w-0"
    :data-activity-id="group.id"
    :class="{
      'is-open': open,
      'is-active': active,
      'is-grouped': !singleTool && !singleReasoning,
      'is-between-tools': awaitingOutput && !showAll && !layout.entries.length,
    }"
    :data-status="group.status"
  >
    <p v-if="reasoningSummaryOnly" class="buddy-chat-activity-row buddy-chat-activity-group__reasoning" role="status">
      <DesktopIcon :component="Thinking20Regular" class="buddy-chat-activity-row__icon" aria-hidden="true" />
      <BuddyChatShimmerText class="buddy-chat-activity-row__label" :mode="active ? 'continuous' : 'static'">
        {{ active ? t('desktop.chat.processReasoningRunning') : group.status === 'interrupted' ? t('desktop.chat.processReasoningInterrupted') : summary.label }}
      </BuddyChatShimmerText>
    </p>
    <div v-else-if="!singleTool && !singleReasoning" class="buddy-chat-activity-group__bar flex items-center gap-[6px]">
      <button ref="header" class="buddy-chat-activity-group__header buddy-chat-activity-row min-w-0" type="button" :aria-expanded="open" :aria-controls="bodyId" :aria-label="[fullSummary, stateLabel].filter(Boolean).join(' · ')" @click="open = !open">
        <BuddyChatToolIcon v-if="summary.icon !== 'reasoning'" :icon="summary.icon" class="buddy-chat-activity-row__icon" aria-hidden="true" />
        <DesktopIcon v-else :component="Thinking20Regular" class="buddy-chat-activity-row__icon" aria-hidden="true" />
        <BuddyChatShimmerText class="buddy-chat-activity-row__label" :mode="active ? 'continuous' : 'static'">
          {{ open ? fullSummary : summary.label }}
        </BuddyChatShimmerText>
        <span v-if="stateLabel && !group.pendingToolCount && (!active || !group.nodes)" class="buddy-chat-activity-group__status">{{ stateLabel }}</span>
        <span class="buddy-chat-activity-group__toggle grid w-[var(--buddy-chat-activity-icon-size)] h-[var(--buddy-chat-activity-icon-size)] flex-none place-items-center" :class="{ 'is-loading': active && !open }" aria-hidden="true">
          <BuddyChatActivitySpinner v-if="active && !open" />
          <DesktopIcon :component="ChevronRight20Regular" class="buddy-chat-activity-row__chevron" :class="{ 'is-open': open }" />
        </span>
      </button>
      <span v-if="group.approvalCount" class="buddy-chat-activity-group__approval text-warning">{{ t('desktop.chat.activityApprovalCount', { count: group.approvalCount }) }}</span>
      <button v-if="group.issueCount && group.nodes" class="buddy-chat-activity-group__issues flex-none py-[4px] px-[6px] border-0 rounded-micro bg-transparent text-warning text-[11.5px] whitespace-nowrap cursor-pointer hover:bg-warning-surface focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-[2px]" type="button" @click="revealNextIssue">
        {{ t('desktop.chat.activityIssueCount', { count: group.issueCount }) }}
      </button>
      <span v-else-if="group.issueCount" class="buddy-chat-activity-group__issues text-warning text-[length:var(--buddy-chat-tool-font-size)]">{{ t('desktop.chat.activityIssueCount', { count: group.issueCount }) }}</span>
    </div>
    <BuddyChatDisclosure>
      <div v-if="!reasoningSummaryOnly && (showAll || layout.entries.length)" :id="bodyId" ref="content" class="buddy-chat-activity-group__content min-w-0" :class="{ 'is-automatic': !open && !hideLiveStatus }">
        <slot v-if="showAll" name="steps" />
        <template v-for="entry in layout.entries" :key="entry.id">
          <BuddyChatToolRow
            v-if="entry.kind === 'tool'"
            :node="entry" :language="language" :open="isEntryOpen(entry.id)"
            :compact="layout.compact?.get(entry.id)?.position"
            :compact-target="layout.compact?.get(entry.id)?.target"
            :has-next="layout.compact?.get(entry.id)?.hasNext"
            :highlighted="highlightedIssue === entry.id"
            :shimmer="singleTool || !open"
            @toggle="toggleEntry(entry.id)"
          />
          <BuddyChatDisclosure v-else-if="entry.kind === 'tool-details'">
            <BuddyChatActivitySpinner v-if="entry.node.deferred && openEntries?.get(entry.node.id)" />
            <BuddyChatToolDetails
              v-else-if="openEntries?.get(entry.node.id) && canExpandChatTool(entry.node, actions?.canPreviewFile)"
              :data-tool-detail-id="entry.node.toolCallId"
              :tool-call-id="entry.node.toolCallId"
              :data-action-detail-id="entry.node.invocation?.id"
              :error-code="entry.node.errorCode"
              :language="language" :presentation="entry.node.presentation"
              :status="entry.node.status" :tool-name="entry.node.toolName"
            />
          </BuddyChatDisclosure>
          <BuddyChatReasoningRow
            v-else-if="entry.kind === 'reasoning'"
            :shimmer="singleReasoning"
            :node="entry" :language="language" :open="isEntryOpen(entry.id)"
            @toggle="toggleEntry(entry.id)"
          />
        </template>
        <button v-if="open && showBottomCollapse" class="buddy-chat-activity-group__collapse buddy-chat-activity-row flex mt-[4px] text-muted text-[length:var(--buddy-chat-caption-font-size)]" type="button" @click="collapseFromBottom">
          <DesktopIcon :component="ChevronUp20Regular" class="buddy-chat-activity-row__icon" aria-hidden="true" />
          {{ t('desktop.chat.activityCollapse') }}
        </button>
      </div>
    </BuddyChatDisclosure>
  </section>
</template>

<style scoped lang="scss">
@use './chatActivityRow' as activity;

@include activity.header;

.buddy-chat-activity-group {
  --buddy-shimmer-base: var(--buddy-text-secondary);
  --buddy-shimmer-duration: 3s;
}

.buddy-chat-activity-group__toggle > * { grid-area: 1 / 1; }

.buddy-chat-activity-group__toggle > .buddy-chat-activity-spinner {
  visibility: hidden;
  animation-play-state: paused;
}

.buddy-chat-activity-group__header:not(:hover, :focus-visible) .buddy-chat-activity-group__toggle.is-loading {
  .buddy-chat-activity-spinner {
    visibility: visible;
    animation-play-state: running;
  }

  .buddy-chat-activity-row__chevron { visibility: hidden; }
}

.buddy-chat-activity-group__status,
.buddy-chat-activity-group__approval {
  flex: none;
  color: var(--buddy-text-muted);
  font-size: var(--buddy-chat-tool-font-size);
  white-space: nowrap;
}

.buddy-chat-activity-group__reasoning {
  margin-block: 0;
  cursor: default;

  &:not(:disabled):hover { background: transparent; }
}

.buddy-chat-activity-group__content.is-automatic[inert] {
  display: none;
}

.is-grouped > .buddy-chat-activity-group__content {
  margin-block: var(--buddy-chat-gap-tight, 4px);
  padding-inline-start: var(--buddy-chat-activity-indent);
}
</style>
