import type { Ref } from 'vue'
import type { TaskMarks, TaskResultIntent } from '../../contracts'
import { useDocumentVisibility, useEventListener, useIntersectionObserver, useMutationObserver, useWindowFocus } from '@vueuse/core'
import { computed, onScopeDispose, shallowRef, watch } from 'vue'

export function useTaskResultRead(options: {
  root: Readonly<Ref<HTMLElement | null>>
  conversationId: Readonly<Ref<string | null>>
  branchId: Readonly<Ref<string | null>>
  resultIntent: Readonly<Ref<TaskResultIntent | null>>
  unseenRunIds: Readonly<Ref<ReadonlySet<string> | undefined>>
  marks: () => TaskMarks
  disabled: Readonly<Ref<boolean>>
}) {
  const focused = useWindowFocus()
  const visibility = useDocumentVisibility()
  const targets = shallowRef<HTMLElement[]>([])
  const state = computed(() => {
    const id = options.conversationId.value
    return id ? options.marks().states.value.get(id) : null
  })
  let frame: number | null = null
  let disposed = false
  const acknowledgedInboxRuns = new Set<string>()
  let acknowledged: TaskResultIntent | null = null

  function visible(elements: HTMLElement[]) {
    return !disposed && !options.disabled.value && focused.value && visibility.value === 'visible'
      && elements.some(el => options.root.value?.contains(el) && isResultVisible(el))
  }

  function check() {
    frame = null
    if (disposed)
      return
    const current = state.value
    const intent = options.resultIntent.value
    function requested(runId: string) {
      if (!current || options.conversationId.value !== current.conversationId || options.resultIntent.value !== intent)
        return false
      if (!intent) {
        return (state.value?.unread && state.value.resultRunId === runId)
          || (!acknowledgedInboxRuns.has(runId) && options.unseenRunIds.value?.has(runId))
      }
      return intent.resultRunId === runId && intent !== acknowledged && intent.current()
        && intent.conversationId === current.conversationId && !!intent.location && intent.location.branchId === options.branchId.value
    }
    const candidates = new Map<string, HTMLElement[]>()
    const elements = [...options.root.value?.querySelectorAll<HTMLElement>('[data-task-result-run-id]') ?? []].filter((element) => {
      const id = element.dataset.taskResultRunId
      if (!id || !requested(id))
        return false
      const group = candidates.get(id) ?? []
      group.push(element)
      candidates.set(id, group)
      return true
    })
    if (elements.length !== targets.value.length || elements.some((element, index) => element !== targets.value[index]))
      targets.value = elements
    if (!current)
      return
    for (const [runId, group] of candidates) {
      // Recheck the same observation if another mark mutation delays dispatch.
      const stillVisible = () => !!requested(runId) && visible(group.filter(el => el.dataset.taskResultRunId === runId))
      if (!stillVisible())
        continue
      const targeted = !!intent || !!options.unseenRunIds.value?.has(runId)
      void options.marks().readResult(current.conversationId, runId, current.readRevision, { current: stillVisible, targeted }).then((accepted) => {
        if (!accepted || options.conversationId.value !== current.conversationId)
          return
        if (intent && options.resultIntent.value === intent)
          acknowledged = intent
        if (options.unseenRunIds.value?.has(runId))
          acknowledgedInboxRuns.add(runId)
      })
    }
  }

  function schedule() {
    if (frame === null && !disposed)
      frame = requestAnimationFrame(check)
  }

  watch(options.conversationId, (id) => {
    acknowledgedInboxRuns.clear()
    if (id)
      options.marks().beginVisit(id)
    schedule()
  }, { immediate: true, flush: 'post' })
  watch(() => state.value?.resultRunId, (runId, previous) => {
    if (previous && runId !== previous && acknowledged === options.resultIntent.value)
      acknowledged?.cancel()
  })
  watch(options.unseenRunIds, (ids) => {
    for (const runId of acknowledgedInboxRuns) {
      if (!ids?.has(runId))
        acknowledgedInboxRuns.delete(runId)
    }
    schedule()
  })
  watch([options.resultIntent, options.branchId, state, focused, visibility, options.disabled, options.root], schedule, { flush: 'post' })
  useMutationObserver(options.root, schedule, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-task-result-run-id', 'inert'] })
  useIntersectionObserver(targets, schedule)
  useEventListener(options.root, 'scroll', schedule, { capture: true, passive: true })
  useEventListener(window, 'resize', schedule)
  useEventListener(document, 'focusin', schedule)
  onScopeDispose(() => {
    disposed = true
    if (frame !== null)
      cancelAnimationFrame(frame)
  })
}

export function isResultVisible(element: HTMLElement): boolean {
  if (!element.isConnected || element.closest('[inert], [aria-hidden="true"]'))
    return false
  const bounds = element.getBoundingClientRect()
  let left = Math.max(0, bounds.left)
  let top = Math.max(0, bounds.top)
  let right = Math.min(window.innerWidth, bounds.right)
  let bottom = Math.min(window.innerHeight, bounds.bottom)
  for (let parent: HTMLElement | null = element; parent; parent = parent.parentElement) {
    const style = getComputedStyle(parent)
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0')
      return false
    if (parent === element)
      continue
    const rect = parent.getBoundingClientRect()
    if (style.overflowX !== 'visible') {
      left = Math.max(left, rect.left)
      right = Math.min(right, rect.right)
    }
    if (style.overflowY !== 'visible') {
      top = Math.max(top, rect.top)
      bottom = Math.min(bottom, rect.bottom)
    }
  }
  if (right - left < 1 || bottom - top < 1)
    return false
  const visible = document.elementFromPoint((left + right) / 2, (top + bottom) / 2)
  return visible !== null && element.contains(visible)
}
