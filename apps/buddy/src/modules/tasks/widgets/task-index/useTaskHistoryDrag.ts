import type { Ref } from 'vue'
import type { DesktopTaskPinnedDropPosition } from './taskPinnedItems'
import { KeyboardSensor, useDragDropMonitor, useDraggable, useDroppable } from '@dnd-kit/vue'
import { computed, nextTick } from 'vue'
import { chromeTabDrag } from '@/platform/desktop/chromeTabDrag'
import { contentWindowDrag } from '@/platform/desktop/contentWindowDrag'
import { historyAutoScrollStep } from './taskHistoryAutoScroll'
import { outsideHistorySideBorders, sortInsertionEdge } from './taskHistoryInsertion'

const AUTO_SCROLL_EDGE = 36
const AUTO_SCROLL_MAX_STEP = 12

export function useTaskHistoryDrag(options: {
  id: () => string
  element: Readonly<Ref<HTMLElement | null>>
  handle: Readonly<Ref<HTMLElement | null>>
  data: () => Record<string, unknown>
  type: 'workbench-task' | 'pinned-space'
  disabled?: () => boolean
  keyboardOnly?: () => boolean
  reorderable: () => boolean
  reorderTarget: () => boolean
  start: () => void
  end: () => void
  over: (position: DesktopTaskPinnedDropPosition | null) => void
  drop: (position: DesktopTaskPinnedDropPosition) => void
}) {
  const draggableElement = computed(() => options.disabled?.() ? null : options.element.value)
  const draggableHandle = computed(() => options.disabled?.() ? null : options.handle.value)
  useDraggable({ id: options.id, type: options.type, element: draggableElement, handle: draggableHandle, disabled: options.disabled, sensors: () => options.keyboardOnly?.() ? [KeyboardSensor] : undefined, data: () => ({ ...options.data(), pinned: options.reorderable() }) })
  useDroppable({ id: () => `pin:${options.id()}`, element: options.element, accept: ['workbench-task', 'pinned-space'], disabled: () => !options.reorderTarget() })
  let position: DesktopTaskPinnedDropPosition | null = null
  let escalated = false
  let scrollFrame = 0
  let scrollViewport: { element: HTMLElement, bounds: Pick<DOMRect, 'top' | 'bottom'> } | null = null
  let scrollPointerY = 0

  function stopAutoScroll() {
    if (scrollFrame)
      cancelAnimationFrame(scrollFrame)
    scrollFrame = 0
    scrollViewport = null
  }

  function autoScrollTick() {
    scrollFrame = 0
    if (!scrollViewport)
      return
    const step = historyAutoScrollStep(scrollViewport.bounds, scrollPointerY, AUTO_SCROLL_EDGE, AUTO_SCROLL_MAX_STEP)
    if (!step)
      return
    const previous = scrollViewport.element.scrollTop
    scrollViewport.element.scrollTop = previous + step
    if (scrollViewport.element.scrollTop !== previous)
      scrollFrame = requestAnimationFrame(autoScrollTick)
  }

  function updateAutoScroll(row: HTMLElement, y: number) {
    scrollPointerY = y
    if (!scrollViewport) {
      const element = row.closest<HTMLElement>('.v-vl')
      if (!element)
        return
      scrollViewport = { element, bounds: element.getBoundingClientRect() }
    }
    if (!scrollFrame && historyAutoScrollStep(scrollViewport.bounds, y, AUTO_SCROLL_EDGE, AUTO_SCROLL_MAX_STEP))
      scrollFrame = requestAnimationFrame(autoScrollTick)
  }

  function cancelWindowDrag() {
    chromeTabDrag.cancel()
    if (contentWindowDrag.session.value?.type === 'pointer')
      contentWindowDrag.cancel()
  }

  function acceptsSource(source: { id: unknown, data: Record<string, unknown> } | null | undefined, targetGroup: string | undefined) {
    return !!source && source.id !== options.id() && options.reorderTarget() && Boolean(source.data.pinned) && !!targetGroup && source.data.reorderGroup === targetGroup
  }

  useDragDropMonitor({
    onDragStart(event) {
      escalated = false
      stopAutoScroll()
      if (event.operation.source?.id === options.id() && options.reorderable())
        options.start()
    },
    onDragMove(event) {
      const row = options.element.value
      const source = event.operation.source
      const point = event.to ?? event.operation.position.current
      if (source?.id === options.id() && options.reorderable() && options.type === 'workbench-task') {
        const history = row?.ownerDocument.querySelector('[data-task-history]')
        const bounds = history?.getBoundingClientRect()
        if (escalated) {
          // Pointer is back inside the sidebar: abandon the window preview and resume sorting in place.
          if (point && bounds && !outsideHistorySideBorders(point, bounds)) {
            cancelWindowDrag()
            escalated = false
          }
        }
        else if (point && bounds) {
          const startWindowDrag = (options.data().startWindowDrag ?? options.data().startPointer) as ((event: Event | undefined, handle: Element | undefined) => boolean) | undefined
          if (startWindowDrag && outsideHistorySideBorders(point, bounds)) {
            escalated = true
            if (position) {
              position = null
              options.over(null)
            }
            startWindowDrag(event.nativeEvent, options.handle.value ?? row ?? undefined)
          }
        }
        if (!escalated && row && point)
          updateAutoScroll(row, point.y)
        else
          stopAutoScroll()
      }
      const targetGroup = options.data().reorderGroup as string | undefined
      const next = !escalated && contentWindowDrag.session.value?.type !== 'pointer' && row && point && acceptsSource(source, targetGroup)
        ? sortInsertionEdge(row, point)
        : null
      if (position !== next) {
        position = next
        options.over(position)
      }
    },
    onDragEnd(event) {
      stopAutoScroll()
      const source = event.operation.source
      const row = options.element.value
      const accepts = acceptsSource(source, options.data().reorderGroup as string | undefined)
      if (!escalated && event.nativeEvent?.type === 'pointerup') {
        // Recompute from the release point: the last dragmove may have been over another row or a gap.
        const { clientX, clientY } = event.nativeEvent as PointerEvent
        const hit = row?.ownerDocument.elementFromPoint(clientX, clientY)
        position = row && hit && row.contains(hit) && accepts ? sortInsertionEdge(row, { x: clientX, y: clientY }) : null
      }
      if (!escalated && !event.canceled && accepts && position)
        options.drop(position)
      position = null
      escalated = false
      if (source?.id === options.id())
        void nextTick(options.end)
    },
  })
}
