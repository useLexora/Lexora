import type { LocalChangeSetSummary } from '@buddy-shared/changes/changeApi'
import type { LocalConversationTimelineItem, LocalConversationTimelinePage, LocalMessage, LocalTimelineEventWindow } from '@buddy-shared/conversation/conversationApi'
import type { LocalApproval } from '@buddy-shared/permissions/approvalApi'
import type { LocalRun, LocalRunEvent, LocalRunOutput } from '@buddy-shared/runs/runApi'
import type { ChatRunEventBuckets } from '../../model/runs/typing'
import type { ChatRunProjectionState } from './typing'
import { computed, shallowRef } from 'vue'
import {
  hasChatRunEventSequenceGap,
  mergeChatRunEventBuckets,
  mergeChatRunEvents,
} from '../../model/runs/chatRunEventBuckets'
import {
  isRunSignalEvent,
  mergeChangeSets,
  mergeOlderTimelineItems,
  mergeRunOutputs,
  mergeTailTimelineItems,
  reconcileTimelineEventBuckets,
  timelineItemKey,
} from '../../model/runs/chatTimelineMerge'

export function useChatRunProjection() {
  const latest = shallowRef<ReadonlyArray<LocalConversationTimelineItem>>([])
  const reading = shallowRef<{ items: readonly LocalConversationTimelineItem[], older: string | null, newer: string } | null>(null)
  const timelineItems = computed(() => reading.value?.items ?? latest.value)
  const messages = computed<ReadonlyArray<LocalMessage>>(() => timelineItems.value.filter(
    (item): item is Extract<LocalConversationTimelineItem, { kind: 'message' }> => item.kind === 'message',
  ))
  const runs = shallowRef<ReadonlyArray<LocalRun>>([])
  const runSignalEvents = shallowRef<ReadonlyArray<LocalRunEvent>>([])
  const runEventBuckets = shallowRef<ChatRunEventBuckets>(new Map())
  const runOutputs = shallowRef<ReadonlyArray<LocalRunOutput>>([])
  const changeSets = shallowRef<ReadonlyArray<LocalChangeSetSummary>>([])
  const approvals = shallowRef<ReadonlyArray<LocalApproval>>([])
  const latestCursor = shallowRef<string | null>(null)
  const timelineCursor = computed(() => reading.value ? reading.value.older : latestCursor.value)
  const rebasingHistory = shallowRef(false)
  const hasOlderMessages = computed(() => rebasingHistory.value || timelineCursor.value !== null)
  const hasNewerMessages = computed(() => !!reading.value)
  const knownRunIds = new Set<string>()
  const dirtyRunIds = new Set<string>()
  const loadedWindows = new Map<string, LocalTimelineEventWindow>()
  function commitWindow(window: LocalTimelineEventWindow, events: readonly LocalRunEvent[], mode: 'append' | 'replace' | 'quarantined') {
    const current = runEventBuckets.value
    const next = new Map(current)
    if (mode !== 'append')
      next.delete(window.runId)
    if (mode === 'replace') {
      events = [...events, ...(current.get(window.runId)?.events.filter(event => event.sequence > window.throughSequence) ?? [])]
    }
    const reconciled = reconcileTimelineEventBuckets(next, events, [], new Set([window.runId]))
    runEventBuckets.value = reconciled.buckets
    runSignalEvents.value = reconciled.signals
    loadedWindows.set(window.runId, window)
  }

  let hasLoadedTimelinePage = false
  let snapshotBoundaryKey: string | null = null

  function mergePage(page: LocalConversationTimelinePage) {
    upsertRuns(page.runs)
    const unchanged = new Set<string>()
    const replaced = new Set<string>()
    for (const window of page.eventWindows ?? []) {
      if (!window.summarized)
        continue
      const previous = loadedWindows.get(window.runId)
      if (previous?.summarized && previous.count === window.count && previous.throughSequence === window.throughSequence) {
        unchanged.add(window.runId)
        continue
      }
      loadedWindows.set(window.runId, window)
      replaced.add(window.runId)
    }
    const reconciled = reconcileTimelineEventBuckets(
      runEventBuckets.value,
      page.runEvents.filter(event => !unchanged.has(event.runId)),
      page.eventWindows ? page.runs.filter(run => replaced.has(run.id)) : page.runs,
      dirtyRunIds,
    )
    runSignalEvents.value = reconciled.signals
    runEventBuckets.value = reconciled.buckets
    dirtyRunIds.clear()
    runOutputs.value = mergeRunOutputs(runOutputs.value, page.outputs)
    changeSets.value = mergeChangeSets(changeSets.value, page.changeSets)
  }

  function applySnapshot(page: LocalConversationTimelinePage, pendingApprovals: ReadonlyArray<LocalApproval>) {
    if (!hasLoadedTimelinePage) {
      latest.value = page.items
      latestCursor.value = page.nextCursor
      rebasingHistory.value = false
      hasLoadedTimelinePage = true
    }
    else {
      latest.value = mergeTailTimelineItems(latest.value, page.items)
    }
    const tail = page.items.at(-1)
    snapshotBoundaryKey = tail ? timelineItemKey(tail) : null
    mergePage(page)
    approvals.value = pendingApprovals
  }

  function prependPage(page: LocalConversationTimelinePage): boolean {
    const currentIds = new Set(timelineItems.value.map(timelineItemKey))
    const prepended = page.items.some(item => !currentIds.has(timelineItemKey(item)))
    const items = mergeOlderTimelineItems(timelineItems.value, page.items)
    if (reading.value) {
      reading.value = { ...reading.value, items, older: page.nextCursor }
    }
    else {
      latest.value = items
      latestCursor.value = page.nextCursor
    }
    mergePage(page)
    return prepended
  }

  function displayPage(page: LocalConversationTimelinePage, append: boolean) {
    const prior = append ? reading.value : null
    const items = prior ? mergeTailTimelineItems(prior.items, page.items) : page.items
    const older = prior ? prior.older : page.nextCursor
    const first = latest.value[0]
    mergePage(page)
    if (page.newerCursor && (!first || !page.items.some(item => timelineItemKey(item) === timelineItemKey(first)))) {
      reading.value = { items, older, newer: page.newerCursor }
      return
    }
    latest.value = mergeOlderTimelineItems(latest.value, items)
    latestCursor.value = older
    reading.value = null
  }

  function appendEvents(incoming: ReadonlyArray<LocalRunEvent>): boolean {
    const sequenceGapDetected = hasChatRunEventSequenceGap(runEventBuckets.value, incoming)
    const signals = incoming.filter(isRunSignalEvent)
    if (signals.length)
      runSignalEvents.value = mergeChatRunEvents(runSignalEvents.value, signals)
    const startedRuns = new Map<string, string>()
    for (const event of incoming) {
      if (event.type === 'run.started') {
        startedRuns.set(event.runId, event.createdAt)
      }
      else if (
        !startedRuns.has(event.runId)
        && (
          event.type === 'run.progress'
          || event.type === 'message.started'
          || event.type === 'message.delta'
          || event.type === 'message.completed'
          || event.type.startsWith('message.block.')
          || event.type.startsWith('tool.')
          || event.type.startsWith('approval.')
          || event.type.startsWith('context.compaction.')
        )
      ) {
        startedRuns.set(event.runId, '')
      }
    }
    if (startedRuns.size > 0) {
      let changed = false
      const nextRuns = runs.value.map((run) => {
        const startedAt = startedRuns.get(run.id)
        if (startedAt === undefined || run.status !== 'queued')
          return run
        changed = true
        return { ...run, status: 'running' as const, startedAt: startedAt || run.startedAt }
      })
      if (changed)
        runs.value = nextRuns
    }
    const previous = runEventBuckets.value
    runEventBuckets.value = mergeChatRunEventBuckets(previous, incoming)
    for (const event of incoming) {
      if (runEventBuckets.value.get(event.runId) !== previous.get(event.runId))
        dirtyRunIds.add(event.runId)
    }
    return sequenceGapDetected
  }

  function upsertRuns(incoming: ReadonlyArray<LocalRun>) {
    const byId = new Map(runs.value.map(run => [run.id, run]))
    for (const run of incoming) {
      byId.set(run.id, run)
      knownRunIds.add(run.id)
    }
    runs.value = [...byId.values()].sort((left, right) => right.startedAt.localeCompare(left.startedAt))
  }

  function upsertMessage(message: LocalMessage) {
    latest.value = mergeTailTimelineItems(latest.value, [{ ...message, kind: 'message' }])
  }

  function getRefreshBoundaryKey(): string | null {
    if (!hasLoadedTimelinePage)
      return snapshotBoundaryKey
    const running = latest.value.find(item => item.kind === 'extension-action' && item.status === 'running')
    return running ? timelineItemKey(running) : snapshotBoundaryKey
  }

  function clear() {
    snapshotBoundaryKey = null
    rebasingHistory.value = false
    hasLoadedTimelinePage = false
    latestCursor.value = null
    reading.value = null
    latest.value = []
    runs.value = []
    runSignalEvents.value = []
    runEventBuckets.value = new Map()
    runOutputs.value = []
    changeSets.value = []
    approvals.value = []
    knownRunIds.clear()
    loadedWindows.clear()
    dirtyRunIds.clear()
  }

  function replaceTurn(run: LocalRun, replacedMessageId: string, retainReplacedMessage: boolean) {
    const replacedIndex = timelineItems.value.findIndex(item => item.kind === 'message' && item.id === replacedMessageId)
    if (replacedIndex < 0) {
      clear()
      upsertRuns([run])
      return
    }
    rebasingHistory.value = hasOlderMessages.value
    let retainedTimeline = timelineItems.value.slice(0, replacedIndex + (retainReplacedMessage ? 1 : 0))
    if (!retainReplacedMessage) {
      const anchor = retainedTimeline.findLastIndex(item => item.kind === 'message' && item.role !== 'tool')
      retainedTimeline = retainedTimeline.filter((item, index) => index <= anchor || item.kind !== 'message')
    }
    const retainedRunIds = new Set(retainedTimeline.flatMap(item => item.kind === 'message' && item.runId ? [item.runId] : []))
    reading.value = null
    latest.value = retainedTimeline
    runs.value = runs.value.filter(run => retainedRunIds.has(run.id))
    runSignalEvents.value = runSignalEvents.value.filter(event => retainedRunIds.has(event.runId))
    runEventBuckets.value = new Map([...runEventBuckets.value].filter(([runId]) => retainedRunIds.has(runId)))
    for (const runId of loadedWindows.keys()) {
      if (!retainedRunIds.has(runId))
        loadedWindows.delete(runId)
    }
    for (const runId of dirtyRunIds) {
      if (!retainedRunIds.has(runId))
        dirtyRunIds.delete(runId)
    }
    runOutputs.value = runOutputs.value.filter(output => retainedRunIds.has(output.runId))
    changeSets.value = changeSets.value.filter(changeSet => retainedRunIds.has(changeSet.runId))
    approvals.value = []
    knownRunIds.clear()
    for (const retainedRun of runs.value)
      knownRunIds.add(retainedRun.id)
    hasLoadedTimelinePage = false
    latestCursor.value = null
    const first = retainedTimeline[0]
    snapshotBoundaryKey = first ? timelineItemKey(first) : null
    upsertRuns([run])
  }

  const state: ChatRunProjectionState = {
    approvals,
    changeSets,
    hasOlderMessages,
    hasNewerMessages,
    messages,
    runEventBuckets,
    runOutputs,
    runs,
    runSignalEvents,
    latestItemId: computed(() => latest.value.at(-1)?.id ?? null),
    timelineItems,
  }

  return {
    state,
    appendEvents,
    applySnapshot,
    loadedWindows,
    commitWindow,
    clear,
    getRefreshBoundaryKey,
    hasRun: (runId: string) => knownRunIds.has(runId),
    prependPage,
    displayPage,
    reading,
    latest,
    replaceTurn,
    timelineCursor,
    upsertRuns,
    upsertMessage,
  }
}
