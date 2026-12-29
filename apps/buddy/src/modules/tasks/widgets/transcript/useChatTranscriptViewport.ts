import type { VirtualItem, Virtualizer } from '@tanstack/vue-virtual'
import type { ComponentPublicInstance, Ref } from 'vue'
import type { ChatTranscriptDisplayRow } from '../../model/transcript/chatMessageTime'
import type { BuddyChatTranscriptViewportHandle, ChatMessageScrollAnchor, ChatMessageScrollMetrics, ChatSearchPosition } from './chatMessageViewport'
import { defaultRangeExtractor, elementScroll, measureElement, observeElementOffset, observeElementRect, useVirtualizer } from '@tanstack/vue-virtual'
import { useEventListener } from '@vueuse/core'
import { computed, inject, nextTick, onBeforeUnmount, onMounted, shallowRef, watch } from 'vue'
import { useContentWindowScope } from '@/platform/desktop/useContentWindowScope'
import { prepareMarkdownLayout } from '@/shared/ui/markdown/prepareMarkdownLayout'
import { createChatFrameTask } from './chatMessageViewport'
import { createChatTranscriptEstimator, readChatTranscriptEstimateLayout } from './chatTranscriptEstimates'
import { useExpandChatInput } from './chatTranscriptPresentation'
import { chatProjectionViewportKey, projectedTranscriptKey } from './taskTranscriptProjection'
import { useChatSearchHighlight } from './useChatSearchHighlight'
import { useChatTranscriptRetention } from './useChatTranscriptRetention'

const OPENING_LAYOUT_TIMEOUT_MS = 800
// TanStack still pins resized rows at distance zero when followOnAppend is off.
const DISABLED_END_THRESHOLD = -1

interface TranscriptViewportEvents {
  onActiveMessageChange: (messageId: string | null) => void
  onContentResize: (metrics: ChatMessageScrollMetrics) => void
  onReaderScrollIntent: (towardTail: boolean) => void
  onScroll: (metrics: ChatMessageScrollMetrics, options: { userInitiated: boolean }) => void
}

interface TranscriptViewportOptions {
  rows: () => readonly ChatTranscriptDisplayRow[]
  hasTail: () => boolean
  hasOlderMessages: () => boolean
  following: () => boolean
  restoring?: () => boolean
  editingMessageId: () => string | null
}

export function useChatTranscriptViewport(
  root: Readonly<Ref<HTMLElement | null>>,
  content: Readonly<Ref<HTMLElement | null>>,
  options: TranscriptViewportOptions,
  events: TranscriptViewportEvents,
) {
  const { ownerDocument } = useContentWindowScope()
  const viewport = computed(() => content.value?.closest<HTMLElement>('.buddy-chat-transcript-viewport__scrollport') ?? null)
  watch(viewport, (element) => {
    if (element) {
      element.tabIndex = 0
      element.dataset.chatScrollViewport = ''
    }
  }, { flush: 'post' })
  const estimateHeight = createChatTranscriptEstimator()
  const element = inject(chatProjectionViewportKey, null)
  const transcript = inject(projectedTranscriptKey, null)
  const projection = element && { element, anchor: transcript?.list.showReturnToLatest ? transcript.anchor : null }
  const estimateLayout = shallowRef(projection
    ? readChatTranscriptEstimateLayout(projection.element, projection.element.clientWidth)
    : { width: 800, fontSize: 14, lineHeight: 24, codeFontSize: 12, rem: 16 })
  const replacementGapKey = 'turn-replacement-gap'
  const replacement = shallowRef<{ anchorKey: string, height: number, following: boolean } | null>(null)
  const rows = computed(() => {
    const result: { key: string, messageId: string | null, estimate: number, items: ChatTranscriptDisplayRow[], spacer?: boolean }[] = []
    const source = options.rows()
    let start = 0
    for (let index = 0; index < source.length; index++) {
      const row = source[index]!
      const next = source[index + 1]
      if (row.kind === 'day-divider' || isReplyIdentity(row, next))
        continue
      if (next?.kind === 'activity' && canGroupRunActivity(row, next.turn.runId))
        index++
      const items = source.slice(start, index + 1)
      const estimate = items.reduce((height, item) => height + estimateHeight(item, estimateLayout.value), 0)
      result.push({ key: row.key, messageId: messageId(row), estimate, items })
      if (replacement.value?.following && replacement.value.anchorKey === row.key)
        result.push({ key: replacementGapKey, messageId: null, estimate: 0, items: [], spacer: true })
      start = index + 1
    }
    if (options.hasTail())
      result.push({ key: 'pending-user-questions', messageId: null, estimate: 120, items: [] })
    return result
  })
  const rowKeys = computed(() => rows.value.map(row => row.key))
  const indexes = computed(() => ({
    keys: new Map(rows.value.map((row, index) => [row.key, index])),
    messages: new Map(rows.value.flatMap((row, index) => row.messageId ? [[row.messageId, index] as const] : [])),
  }))
  const editingKey = computed(() => rows.value.find(row => row.messageId === options.editingMessageId())?.key ?? null)
  const rangeExtractor = projection ? computed(() => defaultRangeExtractor) : useChatTranscriptRetention(root, rowKeys, editingKey)
  const navigationOffset = shallowRef(0)
  const widthEstimates = new Map<string, number>()
  const contentInsets = new Map<string, number>()
  watch(rowKeys, (keys) => {
    const current = new Set(keys)
    for (const cache of [widthEstimates, contentInsets]) {
      for (const key of cache.keys()) {
        if (!current.has(key))
          cache.delete(key)
      }
    }
  })
  const requestedAnchor = shallowRef<ChatMessageScrollAnchor | null>(null)
  const viewportHeight = shallowRef(0)
  const oversizedTail = computed(() => viewportHeight.value > 0 && (rows.value.at(-1)?.estimate ?? 0) > viewportHeight.value)
  const navigationRange = computed(() => {
    const extract = rangeExtractor.value
    const index = requestedAnchor.value ? anchorIndex(requestedAnchor.value) : undefined
    const trimTail = !projection && oversizedTail.value
    return (range: Parameters<typeof extract>[0]) => {
      const visible = extract(trimTail && range.endIndex === range.count - 1 ? { ...range, overscan: 1 } : range)
      return index === undefined ? visible : [...new Set([...visible, index])].sort((a, b) => a - b)
    }
  })
  const expandInput = useExpandChatInput()
  const search = useChatSearchHighlight()
  let rowPosition: { key: string, inset: (row: HTMLElement, height: number) => number } | null = null
  let layoutAnchor: ChatMessageScrollAnchor | null = null
  let width = 0
  let generation = 0
  let disposed = false
  let readerIntentUntil = 0
  let lastReaderTop: number | null = null
  let pointerDragging = false
  let programmaticTop: number | null = null

  const report = createChatFrameTask(reportMetrics, requestAnimationFrame, cancelAnimationFrame)
  let layoutTimer: ReturnType<typeof setTimeout> | undefined
  let pendingLayout: typeof estimateLayout.value | null = null
  function scheduleLayout(layout: typeof estimateLayout.value) {
    pendingLayout = layout
    clearTimeout(layoutTimer)
    layoutTimer = setTimeout(rebuildLayout, 150)
  }

  const virtualizer = useVirtualizer<HTMLElement, HTMLElement>(computed(() => ({
    ...(projection && { initialRect: { width: projection.element.clientWidth, height: projection.element.clientHeight } }),
    initialOffset: () => {
      if (!projection && !options.following())
        return 0
      const anchor = projection?.anchor
      const index = anchor ? anchorIndex(anchor) : undefined
      const before = index === undefined ? rows.value : rows.value.slice(0, index)
      const offset = before.reduce((total, row) => total + row.estimate, options.hasOlderMessages() ? 32 : 24)
      const height = projection?.element.clientHeight ?? viewport.value?.clientHeight ?? 0
      return Math.max(0, offset - (index === undefined ? height - 16 : anchor!.messageOffsetTop))
    },
    count: rows.value.length,
    getScrollElement: () => viewport.value,
    getItemKey: (index: number) => rows.value[index]!.key,
    estimateSize: (index: number) => widthEstimates.get(rows.value[index]!.key) ?? rows.value[index]!.estimate,
    overscan: 3,
    paddingStart: options.hasOlderMessages() ? 32 : 24,
    paddingEnd: 16,
    scrollPaddingStart: navigationOffset.value,
    rangeExtractor: navigationRange.value,
    anchorTo: 'end' as const,
    followOnAppend: options.following(),
    scrollEndThreshold: options.following() ? 48 : DISABLED_END_THRESHOLD,
    onChange: () => report.schedule(),
    scrollToFn: (offset, scrollOptions, instance) => {
      commitContentHeight(instance)
      programmaticTop = offset + (scrollOptions.adjustments ?? 0)
      elementScroll(offset, scrollOptions, instance)
    },
    observeElementRect: (instance, callback) => observeElementRect(instance, (rect) => {
      if (!rect.width || !rect.height)
        return
      const offset = instance.scrollOffset
      if (width && offset !== null && instance.scrollElement && Math.abs(instance.scrollElement.scrollTop - offset) > 1)
        instance.scrollToOffset(offset)
      const layout = readChatTranscriptEstimateLayout(instance.scrollElement!, rect.width)
      if (Object.entries(layout).some(([key, value]) => value !== estimateLayout.value[key as keyof typeof layout])) {
        if (width)
          layoutAnchor ??= captureScrollAnchor()
        scheduleLayout(layout)
      }
      else if (width && Math.abs(width - rect.width) > 0.5) {
        layoutAnchor ??= captureScrollAnchor()
        scheduleLayout(layout)
      }
      width = rect.width
      viewportHeight.value = rect.height
      callback(rect)
    }),
    observeElementOffset: (instance, callback) => observeElementOffset(instance, (offset, scrolling) => {
      if (instance.scrollElement?.clientHeight)
        callback(offset, scrolling)
      else if (!scrolling && instance.scrollOffset !== null)
        callback(instance.scrollOffset, false)
    }),
    measureElement: (element, entry, instance) => {
      const height = measureElement(element, entry, instance)
      if (height || element.offsetParent) {
        measureContentInset(element, instance)
        return height
      }
      return instance.itemSizeCache.get(element.dataset.virtualRowKey!) ?? widthEstimates.get(element.dataset.virtualRowKey!) ?? rows.value[Number(element.dataset.index)]?.estimate ?? 0
    },
  })))

  virtualizer.value.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) => {
    const offset = instance.scrollOffset ?? 0
    if (requestedAnchor.value && item.index === anchorIndex(requestedAnchor.value))
      return false
    return instance.itemSizeCache.has(item.key) ? item.end <= offset : item.start < offset
  }

  function contentHeight(instance: Virtualizer<HTMLElement, HTMLElement>): number {
    return Math.max(instance.getTotalSize(), replacement.value?.height ?? 0, requestedAnchor.value?.rowSize !== undefined ? requestedAnchor.value.metrics.scrollHeight : 0, options.hasTail() ? instance.scrollRect?.height ?? 0 : 0)
  }

  function commitContentHeight(instance: Virtualizer<HTMLElement, HTMLElement>) {
    if (content.value)
      content.value.style.height = `${contentHeight(instance)}px`
  }

  const virtualRows = computed(() => virtualizer.value.getVirtualItems().map(item => ({ ...item, items: rows.value[item.index]!.items, spacer: rows.value[item.index]!.spacer })))
  const totalHeight = computed(() => contentHeight(virtualizer.value))
  const tailOffset = computed(() => Math.max(0, totalHeight.value - virtualizer.value.getTotalSize()))

  watch(rowKeys, (current, previous) => {
    if (!requestedAnchor.value)
      return
    const index = anchorIndex(requestedAnchor.value)
    if (index === undefined)
      requestedAnchor.value = null
    else if (current[index] !== previous[index])
      restoreScrollAnchor(requestedAnchor.value)
  }, { flush: 'post' })

  watch([virtualizer, replacement], () => {
    const index = indexes.value.keys.get(replacementGapKey)
    if (!replacement.value || index === undefined)
      return
    const instance = virtualizer.value
    if (instance.options.getItemKey(index) !== replacementGapKey)
      return
    const current = instance.itemSizeCache.get(replacementGapKey) ?? 0
    const height = Math.max(0, replacement.value.height - (instance.getTotalSize() - current))
    if (Math.abs(current - height) > 0.5)
      instance.resizeItem(index, height)
  }, { flush: 'post' })

  let pendingContentAnchor: ChatMessageScrollAnchor | null = null
  const preparing = shallowRef(!projection && !options.following())
  onMounted(async () => {
    if (projection || preparing.value)
      return
    await nextTick()
    if (viewport.value)
      preparing.value = !options.following() || !!options.restoring?.() || !openingReady(viewport.value)
  })

  watch([viewport, preparing, () => options.restoring?.()], ([view, opening, restoring], _, onCleanup) => {
    if (!opening || restoring || !view)
      return
    const deadline = performance.now() + OPENING_LAYOUT_TIMEOUT_MS
    let ready = false
    let frame: number
    const check = () => {
      const positioned = openingReady(view)
      if ((ready && positioned) || performance.now() >= deadline) {
        preparing.value = false
        return
      }
      ready = positioned
      frame = requestAnimationFrame(check)
    }
    frame = requestAnimationFrame(check)
    onCleanup(() => cancelAnimationFrame(frame))
  }, { flush: 'post' })

  function openingReady(view: HTMLElement) {
    const metrics = readScrollMetrics()
    if (!metrics || layoutAnchor || requestedAnchor.value)
      return false
    const bottom = metrics.scrollTop + metrics.clientHeight
    if (options.following() && metrics.scrollHeight - bottom > 1)
      return false
    const items = virtualizer.value.getVirtualItems()
    return (!rows.value.length || items.length > 0)
      && items.every(item => item.end <= metrics.scrollTop || item.start >= bottom || isMeasured(item))
      && prepareMarkdownLayout(view)
  }

  function prepareTurnReplacement(id: string, following: boolean) {
    finishTurnReplacement()
    const index = indexes.value.messages.get(id)
    const metrics = readScrollMetrics()
    if (index === undefined || !metrics)
      return
    const instance = virtualizer.value
    const row = rows.value[index]!
    const start = (instance.getOffsetForIndex(index, 'start')?.[0] ?? 0) + navigationOffset.value
    const prefixHeight = Math.min(metrics.scrollHeight, start + (instance.itemSizeCache.get(row.key) ?? row.estimate))
    const height = following
      ? prefixHeight + Math.min(metrics.scrollHeight - prefixHeight, metrics.clientHeight)
      : Math.min(metrics.scrollHeight, metrics.scrollTop + metrics.clientHeight)
    replacement.value = { anchorKey: row.key, height: Math.max(metrics.clientHeight, height), following }
  }

  function finishTurnReplacement() {
    const index = indexes.value.keys.get(replacementGapKey)
    const instance = virtualizer.value
    if (index !== undefined && instance.options.getItemKey(index) === replacementGapKey)
      instance.resizeItem(index, 0)
    replacement.value = null
  }

  function reportMetrics() {
    search.prune()
    let metrics = readScrollMetrics()
    if (!metrics)
      return
    const anchor = requestedAnchor.value
    if (anchor) {
      const instance = virtualizer.value
      const index = anchorIndex(anchor)
      const items = instance.getVirtualItems()
      const item = items.find(item => item.index === index)
      if (item && isMeasured(item)) {
        const row = instance.elementsCache.get(item.key)!
        if (preparing.value && !prepareMarkdownLayout(viewport.value!, row)) {
          pendingContentAnchor = anchor
          report.schedule()
          return
        }
        if (pendingContentAnchor === anchor) {
          pendingContentAnchor = null
          instance.scrollToIndex(item.index, { align: 'start' })
          report.schedule()
          return
        }
        const position = rowPosition
        if (position?.key === item.key) {
          rowPosition = null
          const inset = Math.max(-item.start, position.inset(row, metrics.clientHeight))
          if (Math.abs(inset) > 1) {
            restoreScrollAnchor({ ...anchor, messageOffsetTop: -inset })
            return
          }
        }
        const tail = items.filter(row => row.index >= item.index)
        const measuredTail = tail.length === rows.value.length - item.index && tail.every(isMeasured)
        const message = rows.value[item.index]!.items.find(row => row.kind === 'message')
        if (item.size < -anchor.messageOffsetTop && !message?.streaming) {
          restoreScrollAnchor({
            ...anchor,
            rowSize: item.size,
            messageOffsetTop: -Math.max(0, item.size - metrics.clientHeight),
            metrics: { ...metrics, scrollHeight: instance.getTotalSize() },
          })
          return
        }
        const rawTarget = item.start - anchor.messageOffsetTop
        const max = Math.max(0, instance.getTotalSize() - metrics.clientHeight)
        const target = Math.max(0, Math.min(rawTarget, max))
        const reached = Math.abs(metrics.scrollTop - rawTarget) < 1
          || (Math.abs(metrics.scrollTop - target) < 1 && measuredTail)
        if (item.size >= -anchor.messageOffsetTop && reached) {
          requestedAnchor.value = null
          commitContentHeight(instance)
          metrics = readScrollMetrics() ?? metrics
        }
      }
    }
    if (layoutAnchor || requestedAnchor.value)
      return
    events.onContentResize(metrics)
    if (options.following() && metrics.scrollHeight - metrics.clientHeight - metrics.scrollTop > 1)
      virtualizer.value.scrollToEnd()
    const current = virtualizer.value.getVirtualItems().find(item => item.end > metrics.scrollTop && item.start < metrics.scrollTop + metrics.clientHeight && rows.value[item.index]?.messageId)
    events.onActiveMessageChange(current ? rows.value[current.index]?.messageId ?? null : null)
  }

  function measureContentInset(element: HTMLElement, instance: Virtualizer<HTMLElement, HTMLElement>) {
    const key = element.dataset.virtualRowKey!
    const body = element.querySelector<HTMLElement>('[data-message-id] .buddy-chat-message__body')
    if (!body || !element.offsetParent)
      return
    const inset = body.getBoundingClientRect().top - element.getBoundingClientRect().top
    const index = Number(element.dataset.index)
    const anchor = requestedAnchor.value
    const rowAnchor = anchor && anchorIndex(anchor) === index ? anchor : null
    const previous = rowAnchor?.contentOffsetTop ?? contentInsets.get(key)
    contentInsets.set(key, inset)
    if (previous === undefined || Math.abs(inset - previous) <= 0.5)
      return
    if (rowAnchor?.contentOffsetTop !== undefined) {
      restoreScrollAnchor(rowAnchor)
    }
    else if (!anchor && !options.following()) {
      const item = instance.measurementsCache[index]
      const offset = instance.scrollOffset ?? 0
      const metrics = readScrollMetrics()
      if (item && metrics && item.start <= offset && item.end > offset) {
        restoreScrollAnchor({ rowKey: key, rowSize: item.size, contentOffsetTop: previous, messageId: rows.value[index]?.messageId ?? '', messageOffsetTop: item.start - offset, metrics })
      }
    }
  }

  function isMeasured(item: VirtualItem): boolean {
    const element = virtualizer.value.elementsCache.get(item.key)
    return !!element?.isConnected && !!element.offsetParent && Math.abs(element.offsetHeight - item.size) < 1
  }

  function rebuildLayout() {
    layoutTimer = undefined
    if (!readScrollMetrics()) {
      pendingLayout = null
      layoutAnchor = null
      return
    }
    if (pendingLayout)
      estimateLayout.value = pendingLayout
    pendingLayout = null
    const anchor = layoutAnchor
    layoutAnchor = null
    const revision = generation
    const following = options.following()
    for (const [key, height] of virtualizer.value.itemSizeCache)
      widthEstimates.set(String(key), height)
    virtualizer.value.measure()
    void nextTick(() => {
      if (disposed || revision !== generation)
        return
      if (following)
        scrollToTail()
      else if (anchor)
        restoreScrollAnchor(anchor)
    })
  }

  function readScrollMetrics(): ChatMessageScrollMetrics | null {
    const element = viewport.value
    return element?.clientHeight ? { clientHeight: element.clientHeight, scrollHeight: element.scrollHeight, scrollTop: element.scrollTop } : null
  }

  function captureScrollAnchor(): ChatMessageScrollAnchor | null {
    const metrics = readScrollMetrics()
    if (!metrics)
      return null
    if (requestedAnchor.value)
      return { ...requestedAnchor.value, metrics }
    const scrollTop = programmaticTop !== null && Math.abs(programmaticTop - metrics.scrollTop) <= 0.5
      ? programmaticTop
      : metrics.scrollTop
    const items = virtualizer.value.getVirtualItems()
    const item = items.find(item => item.end > scrollTop && !rows.value[item.index]?.spacer)
      ?? items.findLast(item => item.start <= scrollTop && !rows.value[item.index]?.spacer)
    const row = item && rows.value[item.index]
    return item && row ? { rowKey: row.key, rowSize: item.size, ...(contentInsets.has(row.key) ? { contentOffsetTop: contentInsets.get(row.key)! } : {}), messageId: row.messageId ?? '', messageOffsetTop: item.start - scrollTop, metrics } : null
  }

  function anchorIndex(anchor: ChatMessageScrollAnchor): number | undefined {
    return (anchor.rowKey ? indexes.value.keys.get(anchor.rowKey) : undefined) ?? indexes.value.messages.get(anchor.messageId)
  }

  function restoreScrollAnchor(anchor: ChatMessageScrollAnchor): ChatMessageScrollMetrics | null {
    rowPosition = null
    const index = anchorIndex(anchor)
    if (index === undefined)
      return null
    const inset = contentInsets.get(rows.value[index]!.key)
    if (inset !== undefined && anchor.contentOffsetTop !== undefined)
      anchor = { ...anchor, messageOffsetTop: anchor.messageOffsetTop + anchor.contentOffsetTop - inset, contentOffsetTop: inset }
    generation++
    layoutAnchor = null
    requestedAnchor.value = anchor
    navigationOffset.value = anchor.messageOffsetTop
    const instance = virtualizer.value
    if (anchor.rowSize !== undefined && !instance.itemSizeCache.has(rows.value[index]!.key)) {
      for (const [key, height] of instance.itemSizeCache)
        widthEstimates.set(String(key), height)
      widthEstimates.set(rows.value[index]!.key, anchor.rowSize)
      instance.measure()
    }
    instance.setOptions({ ...instance.options, scrollPaddingStart: navigationOffset.value })
    instance.getVirtualItems()
    commitContentHeight(instance)
    instance.scrollToIndex(index, { align: 'start' })
    return readScrollMetrics()
  }

  function scrollToResult(runId: string, current: () => boolean): ChatMessageScrollMetrics | null {
    const index = rows.value.findIndex(row => row.items.some((item) => {
      if (item.kind === 'message')
        return !item.streaming && (item.resultRunId === runId || item.turnResult?.runId === runId)
      if (item.kind === 'agent-turn')
        return item.turn.runId === runId && item.showOutcome !== false && (item.turn.status === 'failed' || item.turn.status === 'cancelled')
      return item.kind === 'turn-result' && item.turn.runId === runId
    }))
    const metrics = readScrollMetrics()
    if (index < 0 || !metrics || !current())
      return null
    const row = rows.value[index]!
    const result = restoreScrollAnchor({ rowKey: row.key, messageId: row.messageId ?? '', messageOffsetTop: 0, metrics })
    search.clear()
    rowPosition = {
      key: row.key,
      inset(element) {
        if (!current())
          return 0
        const marker = [...element.querySelectorAll<HTMLElement>('[data-task-result-run-id]')]
          .find(el => el.dataset.taskResultRunId === runId && el.getBoundingClientRect().height > 0)
        return marker ? marker.getBoundingClientRect().top - element.getBoundingClientRect().top : 0
      },
    }
    report.schedule()
    return result
  }

  function scrollToMessage(id: string, behavior: ScrollBehavior = 'auto', position?: ChatSearchPosition): ChatMessageScrollMetrics | null {
    rowPosition = null
    if (!position?.signal)
      search.clear()
    const index = indexes.value.messages.get(id)
    const metrics = readScrollMetrics()
    if (index === undefined || !metrics)
      return null
    generation++
    layoutAnchor = null
    const row = rows.value[index]!
    const instance = virtualizer.value
    const anchor = { rowKey: row.key, messageId: id, messageOffsetTop: 0, metrics }
    if (position) {
      if (row.items.some(item => item.kind === 'message' && item.message.role === 'user'))
        expandInput(row.key)
      const item = instance.getVirtualItems().find(item => item.index === index)
      const element = instance.elementsCache.get(row.key)
      if (position.signal && item && element && isMeasured(item) && !element.querySelector('.buddy-chat-user-bubble__toggle[aria-expanded="false"]')) {
        const inset = Math.max(-item.start, search.show(element, position, metrics.clientHeight))
        return restoreScrollAnchor({ ...anchor, messageOffsetTop: -inset })
      }
      search.clear()
      rowPosition = { key: row.key, inset: (element, height) => search.show(element, position, height) }
      report.schedule()
    }
    navigationOffset.value = 0
    requestedAnchor.value = anchor
    instance.setOptions({ ...instance.options, scrollPaddingStart: 0 })
    commitContentHeight(instance)
    const target = instance.getOffsetForIndex(index, 'start')?.[0] ?? 0
    const animate = behavior === 'smooth' && Math.abs(target - metrics.scrollTop) <= metrics.clientHeight * 2
      && !ownerDocument.value.defaultView?.matchMedia('(prefers-reduced-motion: reduce)').matches
    instance.scrollToIndex(index, { align: 'start', behavior: animate ? 'smooth' : 'auto' })
    return { ...metrics, scrollTop: target }
  }

  function scrollToTail(): ChatMessageScrollMetrics | null {
    search.clear()
    rowPosition = null
    generation++
    layoutAnchor = null
    requestedAnchor.value = null
    commitContentHeight(virtualizer.value)
    virtualizer.value.scrollToEnd()
    return readScrollMetrics()
  }

  function readerIntent(towardTail = false) {
    search.clearTransient()
    rowPosition = null
    generation++
    programmaticTop = null
    requestedAnchor.value = null
    layoutAnchor = null
    virtualizer.value.cancelScroll()
    readerIntentUntil = performance.now() + 160
    events.onReaderScrollIntent(towardTail)
  }

  function handleScroll() {
    const metrics = readScrollMetrics()
    if (metrics && !layoutAnchor && !requestedAnchor.value) {
      const reachableTop = programmaticTop === null ? null : Math.max(0, Math.min(programmaticTop, metrics.scrollHeight - metrics.clientHeight))
      const programmatic = reachableTop !== null && Math.abs(reachableTop - metrics.scrollTop) < 1
      programmaticTop = null
      const userInitiated = !programmatic && (lastReaderTop !== null || pointerDragging || performance.now() < readerIntentUntil)
      lastReaderTop = userInitiated ? metrics.scrollTop : null
      events.onScroll(metrics, { userInitiated })
    }
    report.schedule()
  }

  function nestedScrollTarget(target: EventTarget | null) {
    const view = viewport.value
    for (let node = target as Element | null; node && node !== view; node = node.parentElement) {
      if (node.getAttribute('data-scrollable') === 'true'
        || (node.scrollHeight > node.clientHeight && /^(?:auto|scroll)$/.test(getComputedStyle(node).overflowY))) {
        return true
      }
    }
    return false
  }

  useEventListener(viewport, 'wheel', (event: WheelEvent) => {
    if (event.defaultPrevented || event.ctrlKey || !event.deltaY || Math.abs(event.deltaX) > Math.abs(event.deltaY) || nestedScrollTarget(event.target))
      return
    readerIntent(event.deltaY > 0)
  }, { passive: true })
  let touchY: number | undefined
  useEventListener(viewport, 'touchstart', (event: TouchEvent) => {
    touchY = event.touches.length === 1 && !nestedScrollTarget(event.target) ? event.touches[0]?.clientY : undefined
  }, { passive: true })
  useEventListener(viewport, 'touchmove', (event: TouchEvent) => {
    const previous = touchY
    if (previous === undefined)
      return
    touchY = event.touches.length === 1 ? event.touches[0]?.clientY : undefined
    if (touchY !== undefined && touchY !== previous && !event.defaultPrevented)
      readerIntent(touchY < previous)
  }, { passive: true })
  useEventListener(viewport, 'keydown', (event: KeyboardEvent) => {
    const target = event.target as Element | null
    if (event.defaultPrevented || target?.closest('input, textarea, [contenteditable="true"]')
      || (event.key === ' ' && target?.closest('button, a')) || nestedScrollTarget(target)) {
      return
    }
    if (['PageDown', 'End', 'ArrowDown', ' '].includes(event.key))
      readerIntent(event.key !== ' ' || !event.shiftKey)
    else if (['PageUp', 'Home', 'ArrowUp'].includes(event.key))
      readerIntent()
  })
  useEventListener(root, 'pointerdown', (event: PointerEvent) => {
    if (event.button !== 0 || (event.target as Element | null)?.closest?.('button, a, input, textarea, [contenteditable="true"]') || nestedScrollTarget(event.target))
      return
    pointerDragging = true
    readerIntent()
  })
  function finishReaderScroll() {
    lastReaderTop = null
    readerIntentUntil = 0
  }
  useEventListener(viewport, 'scrollend', () => {
    // Chromium can dispatch scrollend before the final keyboard scroll event.
    if (lastReaderTop !== null && viewport.value?.scrollTop !== lastReaderTop)
      handleScroll()
    finishReaderScroll()
  })
  useEventListener(() => ownerDocument.value.defaultView, ['pointerup', 'pointercancel'], () => pointerDragging = false)
  useEventListener(() => ownerDocument.value.defaultView, 'blur', () => {
    finishReaderScroll()
    pointerDragging = false
    touchY = undefined
  })

  function measureRow(component: Element | ComponentPublicInstance | null) {
    const element = component && '$el' in component ? component.$el : component as HTMLElement | null
    if (element?.dataset.virtualRowKey !== replacementGapKey)
      virtualizer.value.measureElement(element)
  }

  if (projection) {
    onMounted(() => {
      if (projection.anchor)
        restoreScrollAnchor(projection.anchor)
      else
        scrollToTail()
    })
  }
  const handle: BuddyChatTranscriptViewportHandle = {
    prepareTurnReplacement,
    finishTurnReplacement,
    captureScrollAnchor,
    hasScrollAnchor: anchor => anchorIndex(anchor) !== undefined,
    readScrollMetrics,
    restoreScrollAnchor,
    scrollBy: (deltaY) => {
      readerIntent(deltaY > 0)
      virtualizer.value.scrollBy(deltaY)
      const metrics = readScrollMetrics()
      if (metrics)
        events.onScroll(metrics, { userInitiated: true })
    },
    scrollToResult,
    scrollToMessage,
    scrollToTail,
  }
  onBeforeUnmount(() => {
    disposed = true
    report.cancel()
    clearTimeout(layoutTimer)
  })
  return { handle, handleScroll, preparing, measureRow, virtualRows, totalHeight, tailOffset }
}

function canGroupRunActivity(row: ChatTranscriptDisplayRow, runId: string) {
  if (row.kind === 'agent-turn')
    return row.turn.runId === runId
  return row.kind === 'message' && row.message.role === 'assistant' && row.message.runId === runId
}

function isReplyIdentity(row: ChatTranscriptDisplayRow, next: ChatTranscriptDisplayRow | undefined) {
  return row.kind === 'agent-turn' && row.turn.status === 'running' && row.showIdentity !== false && !row.turn.nodes.length
    && next?.kind === 'message' && next.message.role === 'assistant' && next.message.runId === row.turn.runId
}

function messageId(row: ChatTranscriptDisplayRow): string | null {
  return row.kind === 'message' ? row.message.id : row.kind === 'turn-result' ? row.turn.finalMessageId : null
}
