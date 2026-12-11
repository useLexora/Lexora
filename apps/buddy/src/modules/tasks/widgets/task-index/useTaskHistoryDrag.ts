import type { Ref } from 'vue'
import type { DesktopTaskPinnedDropPosition } from './taskPinnedItems'
import { KeyboardSensor, useDragDropMonitor, useDraggable, useDroppable } from '@dnd-kit/vue'
import { computed, nextTick } from 'vue'
import { contentWindowDrag } from '@/platform/desktop/contentWindowDrag'
import { insertionEdge } from './taskHistoryInsertion'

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
  useDragDropMonitor({
    onDragStart(event) {
      if (event.operation.source?.id === options.id() && options.reorderable())
        options.start()
    },
    onDragMove(event) {
      const row = options.element.value
      const next = contentWindowDrag.session.value?.type !== 'pointer' && row && event.operation.source?.id !== options.id() && options.reorderTarget() && event.operation.source?.data.pinned
        ? insertionEdge(row, event.to ?? event.operation.position.current, event.operation.activatorEvent?.type === 'keydown')
        : null
      if (position !== next) {
        position = next
        options.over(position)
      }
    },
    onDragEnd(event) {
      if (position && event.nativeEvent?.type === 'pointerup') {
        const { clientX, clientY } = event.nativeEvent as PointerEvent
        const row = options.element.value
        const hit = row?.ownerDocument.elementFromPoint(clientX, clientY)
        position = hit && row?.contains(hit) ? insertionEdge(row, { x: clientX, y: clientY }) : null
      }
      if (!event.canceled && position)
        options.drop(position)
      position = null
      if (event.operation.source?.id === options.id())
        void nextTick(options.end)
    },
  })
}
