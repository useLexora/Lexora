import type { Graph } from '@antv/x6'
import type { Ref } from 'vue'
import type { Point } from '../model/connectionGraph'
import { useEventListener } from '@vueuse/core'
import { shallowRef } from 'vue'

function pair(touches: TouchList) {
  const a = touches[0]!
  const b = touches[1]!
  return {
    x: (a.clientX + b.clientX) / 2,
    y: (a.clientY + b.clientY) / 2,
    distance: Math.max(1, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)),
  }
}

export function useConnectionPinch(surface: Readonly<Ref<HTMLElement | null>>, graph: () => Graph | undefined, minScale = 0.5) {
  const pinch = shallowRef<{ anchor: Point, ratio: number }>()
  const capture = { capture: true, passive: false }
  useEventListener(surface, 'touchstart', (event) => {
    const value = graph()
    if (!value || event.touches.length < 2)
      return
    event.preventDefault()
    event.stopPropagation()
    const { x, y, distance } = pair(event.touches)
    pinch.value = { anchor: value.clientToLocal(x, y), ratio: value.zoom() / distance }
  }, capture)
  useEventListener(surface, 'touchmove', (event) => {
    const value = graph()
    if (!value || !pinch.value)
      return
    event.preventDefault()
    event.stopPropagation()
    if (event.touches.length < 2)
      return
    const { x, y, distance } = pair(event.touches)
    const bounds = value.container.getBoundingClientRect()
    value.zoomTo(Math.max(minScale, distance * pinch.value.ratio))
    value.positionPoint(pinch.value.anchor, x - bounds.left, y - bounds.top)
  }, capture)
  useEventListener(surface, ['touchend', 'touchcancel'], (event) => {
    if (pinch.value && !event.touches.length)
      setTimeout(() => pinch.value = undefined, 0)
  }, capture)
  return pinch
}
