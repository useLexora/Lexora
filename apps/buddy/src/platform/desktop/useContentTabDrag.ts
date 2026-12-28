import type { TabDragSource } from './chromeTabDrag'
import { computed } from 'vue'
import { chromeTabDrag } from './chromeTabDrag'
import { contentWindowDrag } from './contentWindowDrag'

export function useContentTabDrag(sourceFor: (handle: Element) => TabDragSource | null, enabled: () => boolean = () => true) {
  const native = computed(() => enabled() && !chromeTabDrag.supported.value)

  function pointerDown(event: PointerEvent) {
    const source = sourceFor(event.currentTarget as Element)
    if (source)
      chromeTabDrag.start(event, source)
  }
  function dragStart(event: DragEvent) {
    const source = native.value && sourceFor(event.currentTarget as Element)
    if (!source || !contentWindowDrag.startNative(event, source))
      event.preventDefault()
  }
  function startPointer(event: Event | undefined, handle: Element | undefined) {
    const source = handle && sourceFor(handle)
    return !!source && contentWindowDrag.startPointer(event, handle, source)
  }
  function startWindowDrag(event: Event | undefined, handle: Element | undefined) {
    const source = handle && sourceFor(handle)
    if (!source || !handle || !event)
      return false
    if (chromeTabDrag.supported.value && 'pointerId' in event && chromeTabDrag.startFromPointer(event as PointerEvent, handle, source))
      return true
    return contentWindowDrag.startPointer(event, handle, source)
  }
  return { native, pointerDown, dragStart, startPointer, startWindowDrag }
}
