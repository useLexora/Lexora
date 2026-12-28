export function historyAutoScrollStep(bounds: Pick<DOMRect, 'top' | 'bottom'>, y: number, edge = 36, maxStep = 12): number {
  if (bounds.bottom - bounds.top <= edge * 2)
    return 0
  if (y < bounds.top + edge)
    return -Math.ceil(maxStep * Math.min(1, (bounds.top + edge - y) / edge))
  if (y > bounds.bottom - edge)
    return Math.ceil(maxStep * Math.min(1, (y - (bounds.bottom - edge)) / edge))
  return 0
}
