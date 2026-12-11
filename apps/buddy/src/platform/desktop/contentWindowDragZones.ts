import type { ObjectDirective } from 'vue'
import type { ContentDragKind } from './contentWindowDrop'

export interface DropZone { kind: ContentDragKind, newWindow?: boolean, paneId?: string, beforeId?: string | null, acceptsTab?: (id: string, beforeId: string | null) => boolean }
const zones = new WeakMap<Element, DropZone>()
function updateZone(element: HTMLElement, binding: { value: DropZone }) {
  zones.set(element, binding.value)
}
export const vContentWindowDrop = {
  mounted: updateZone,
  updated: updateZone,
  beforeUnmount: (element) => { zones.delete(element) },
} satisfies ObjectDirective<HTMLElement, DropZone>

export function nearestDropZone(start: Element | null) {
  for (let el = start; el; el = el.parentElement) {
    const zone = zones.get(el)
    if (zone)
      return { zone, element: el as HTMLElement }
  }
  return null
}

export function tabInsertion(strip: Element, hit: Element, x: number, pinned: boolean, tabId?: string) {
  const slot = insertionAt(strip, hit, x, pinned)
  const accepts = zones.get(strip)?.acceptsTab
  return slot && (!accepts || (tabId && accepts(tabId, slot.beforeId))) ? slot : null
}

function insertionAt(strip: Element, hit: Element, x: number, pinned: boolean) {
  let tab = hit.closest<HTMLElement>('[data-resource-tab]')
  if (!tab) {
    const tabs = (strip.querySelector('[role="tablist"]') ?? strip).children
    let low = 0
    let high = tabs.length
    while (low < high) {
      const middle = (low + high) >>> 1
      if (tabs[middle]!.getBoundingClientRect().right < x)
        low = middle + 1
      else high = middle
    }
    const neighbor = tabs[Math.min(low, tabs.length - 1)]
    tab = neighbor?.matches('[data-resource-tab]') ? neighbor as HTMLElement : null
  }
  if (!tab)
    return { beforeId: null, element: strip, edge: null }
  if ((tab.dataset.pinned === 'true') !== pinned)
    return null
  const { left, right } = tab.getBoundingClientRect()
  if (x < (left + right) / 2)
    return { beforeId: tab.dataset.resourceTab!, element: tab, edge: 'before' as const }
  const next = tab.nextElementSibling as HTMLElement | null
  return { beforeId: next && (next.dataset.pinned === 'true') === pinned ? next.dataset.resourceTab ?? null : null, element: tab, edge: 'after' as const }
}
