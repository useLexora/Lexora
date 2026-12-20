import type { Ref } from 'vue'
import type { Point } from '../model/connectionGraph'
import { useElementSize, useScroll } from '@vueuse/core'
import { computed, nextTick, shallowReactive, shallowRef } from 'vue'
import { graphHeight, nodeDragLimits } from '../model/connectionGraph'

const clamp = (n: number, min: number, max: number) => Math.min(Math.max(min, n), max)

export function useGraphViewport(viewport: Readonly<Ref<HTMLElement | null>>, rows: Readonly<Ref<number>>) {
  const { width, height } = useElementSize(viewport)
  const { y: scrollTop } = useScroll(viewport)
  const compact = computed(() => width.value < 640)
  const positions = shallowReactive(new Map<string, Point>())
  const zoom = shallowRef(100)
  const scale = computed(() => zoom.value / 100)
  const laneHeight = (count = 0) => graphHeight(count, height.value)
  const fullHeight = computed(() => laneHeight(rows.value))
  const scrollRange = computed(() => Math.max(0, fullHeight.value * scale.value - height.value))
  const progress = computed(() => scrollRange.value ? clamp(scrollTop.value / scrollRange.value, 0, 1) : 0.5)
  const bounds = computed(() => ({ width: `${zoom.value}%`, height: `${fullHeight.value * scale.value}px` }))
  const stage = computed(() => ({ width: `${width.value}px`, height: `${fullHeight.value}px`, transform: `translate(-50%, -50%) scale(${scale.value})` }))
  const pannable = computed(() => zoom.value > 100 || scrollRange.value > 0)
  const dragging = shallowRef<string>()
  let drag: { pointer: number, id: string, origin: Point, x: number, y: number, limits?: { lane: number, top: number, bottom: number } } | undefined

  function pixels(point: Point, lane: number) {
    const offset = fullHeight.value === lane ? 0 : (fullHeight.value - lane) * progress.value
    return { x: point.x * width.value, y: point.y * lane + offset }
  }

  function reveal(point: Point, lane: number) {
    const element = viewport.value
    if (!element)
      return
    const range = lane * scale.value - height.value
    if (range > 0)
      element.scrollTop = (point.y * lane * scale.value - height.value / 2) / range * scrollRange.value
    if (zoom.value > 100)
      element.scrollLeft = point.x * width.value * scale.value - width.value / 2
  }

  async function setZoom(value: number) {
    const element = viewport.value
    if (!element)
      return
    const centerX = (element.scrollLeft + width.value / 2) / Math.max(1, scale.value)
    const centerY = scrollRange.value ? (element.scrollTop + height.value / 2) / scale.value : fullHeight.value / 2
    zoom.value = value
    await nextTick()
    element.scrollLeft = centerX * scale.value - width.value / 2
    element.scrollTop = centerY * scale.value - height.value / 2
  }

  function resetLayout() {
    zoom.value = 100
    positions.clear()
    viewport.value?.scrollTo(0, 0)
  }

  function start(event: PointerEvent, id = 'canvas', point?: Point, lane = 0) {
    const element = viewport.value
    if (!element || !event.isPrimary || event.button !== 0 || (id === 'canvas' ? !pannable.value : compact.value))
      return
    const target = event.currentTarget as HTMLElement
    target.setPointerCapture(event.pointerId)
    const origin = point ?? { x: element.scrollLeft, y: element.scrollTop }
    const limits = point ? { lane, ...nodeDragLimits(lane, target.offsetHeight) } : undefined
    drag = { pointer: event.pointerId, id, origin, limits, x: event.clientX, y: event.clientY }
  }

  function move(event: PointerEvent) {
    if (!drag || event.pointerId !== drag.pointer || !width.value || !height.value)
      return
    const dx = event.clientX - drag.x
    const dy = event.clientY - drag.y
    if (!dragging.value && Math.hypot(dx, dy) < 5)
      return
    dragging.value = drag.id
    if (!drag.limits) {
      viewport.value?.scrollTo(drag.origin.x - dx, drag.origin.y - dy)
      return
    }
    const left = drag.origin.x < 0.43
    positions.set(drag.id, {
      x: clamp(drag.origin.x + dx / (width.value * scale.value), left ? 0.1 : 0.755, left ? 0.313 : 0.9),
      y: clamp(drag.origin.y + dy / (drag.limits.lane * scale.value), drag.limits.top, drag.limits.bottom),
    })
  }

  function stop(event: PointerEvent) {
    if (drag?.pointer !== event.pointerId)
      return
    drag = undefined
    if (dragging.value && event.type === 'pointerup') {
      const suppress = (click: MouseEvent) => {
        click.preventDefault()
        click.stopImmediatePropagation()
      }
      const element = viewport.value
      element?.addEventListener('click', suppress, { capture: true, once: true })
      setTimeout(() => element?.removeEventListener('click', suppress, true), 0)
    }
    dragging.value = undefined
  }

  return { compact, zoom, bounds, stage, pannable, positions, dragging, laneHeight, pixels, reveal, resetLayout, setZoom, start, move, stop }
}
