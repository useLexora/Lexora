import type { DesktopTaskPinnedDropPosition } from './taskPinnedItems'
import type { PinnedInsertion } from '@/platform/desktop/contentWindowDrop'

export function insertionEdge(row: Element, point: { x: number, y: number }, keyboard = false): DesktopTaskPinnedDropPosition | null {
  const { left, right, top, bottom, height } = row.getBoundingClientRect()
  if (height <= 0 || point.x < left || point.x >= right || point.y < top || point.y >= bottom)
    return null
  const margin = keyboard ? height / 2 : Math.min(8, height / 4)
  return point.y < top + margin ? 'before' : point.y >= bottom - margin ? 'after' : null
}

export function pinnedHistoryInsertion(
  list: () => HTMLElement | null,
  sourceKey: string,
  reorder: (sourceKey: string, targetKey: string, edge: DesktopTaskPinnedDropPosition) => void,
): PinnedInsertion {
  return (point, hit) => {
    const element = hit?.closest<HTMLElement>('[data-history-pin]')
    const targetKey = element?.dataset.historyPin
    if (!element || !targetKey || targetKey === sourceKey || !list()?.contains(element))
      return null
    const edge = insertionEdge(element, point)
    return edge && { element, edge, commit: () => reorder(sourceKey, targetKey, edge) }
  }
}
