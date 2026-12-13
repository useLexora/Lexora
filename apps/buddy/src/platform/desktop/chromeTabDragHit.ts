import type { ContentWindowDragSession, ContentWindowDragPoint as Point } from '@buddy-electron/shared/desktopApi'
import type { ContentDragHit, ContentDragOrigin, ContentDragWindow } from './contentWindowDrop'
import { frontmostDragHost } from '@buddy-electron/shared/contentWindowPlacement'
import { resolveContentDrop } from './contentWindowDrop'

function taskDetachMargin(origin: ContentDragOrigin) {
  return origin.strip.closest('[data-task-id]') ? 0 : 12
}
const nameOf = (host: ContentDragWindow) => host.nativeName ?? host.id
function contains({ x, y, width, height }: { x: number, y: number, width: number, height: number }, point: Point) {
  return point.x >= x && point.x < x + width && point.y >= y && point.y < y + height
}
function distanceOutside({ x, y, width, height }: { x: number, y: number, width: number, height: number }, point: Point) {
  const dx = point.x < x ? x - point.x : point.x >= x + width ? point.x - (x + width) + 1 : 0
  const dy = point.y < y ? y - point.y : point.y >= y + height ? point.y - (y + height) + 1 : 0
  return Math.hypot(dx, dy)
}
export function documentHit(origin: ContentDragOrigin, host: ContentDragWindow, point: Point) {
  return resolveContentDrop(origin, host, host.window.document.elementFromPoint(point.x, point.y), point, 'tear-off')
}

export function singleWindowTaskHit(origin: ContentDragOrigin, point: Point): ContentDragHit {
  const owner = origin.host.window
  const viewport = { x: 0, y: 0, width: owner.innerWidth, height: owner.innerHeight }
  if (owner.closed || !Number.isFinite(point.x) || !Number.isFinite(point.y) || !viewport.width || !viewport.height)
    return { type: 'invalid' }
  if (contains(viewport, point))
    return documentHit(origin, origin.host, point)
  return distanceOutside(viewport, point) >= taskDetachMargin(origin) ? { type: 'float' } : { type: 'stay', point, host: origin.host }
}

function matchesCapturedPoint(session: ContentWindowDragSession, point: Point, client: Point, zoom: number) {
  const mapping = session.pixelMapping
  if (!mapping)
    return false
  const { sourceOrigin, sourceScale } = mapping
  const display = mapping.displays.find(d => contains(d.bounds, point))
  if (!display || display.scale === sourceScale)
    return false
  // Compare both coordinates in physical pixels when pointer capture spans different display scales.
  const tolerance = (2 * zoom + 1) * Math.max(sourceScale, display.scale)
  const matches = (axis: 'x' | 'y') => {
    const fromClient = sourceOrigin[axis] + client[axis] * zoom * sourceScale
    const fromScreen = display.origin[axis] + (point[axis] - display.bounds[axis]) * display.scale
    return Math.abs(fromClient - fromScreen) <= tolerance
  }
  return matches('x') && matches('y')
}

export function screenHit(
  origin: ContentDragOrigin,
  hosts: readonly ContentDragWindow[],
  session: ContentWindowDragSession,
  event: PointerEvent,
  ignoreWindowName?: string,
  allowMovedOrigin = false,
): ContentDragHit {
  const point = { x: event.screenX, y: event.screenY }
  if (!Number.isFinite(point.x + point.y))
    return { type: 'invalid' }
  const source = session.hosts.find(host => host.name === nameOf(origin.host))
  if (!source)
    return { type: 'invalid' }
  if (!allowMovedOrigin && (
    Math.abs(source.contentBounds.x + event.clientX * source.zoomFactor - point.x) > 2 * source.zoomFactor + 1
    || Math.abs(source.contentBounds.y + event.clientY * source.zoomFactor - point.y) > 2 * source.zoomFactor + 1
  ) && !matchesCapturedPoint(session, point, { x: event.clientX, y: event.clientY }, source.zoomFactor)) {
    return { type: 'invalid' }
  }
  const candidates = session.hosts.filter(host => host.name !== ignoreWindowName && contains(host.bounds, point))
  if (candidates.length === 0) {
    if (origin.source.kind === 'task' && !ignoreWindowName && !origin.liveDetached?.() && distanceOutside(source.bounds, point) < taskDetachMargin(origin))
      return { type: 'stay', point: { x: event.clientX, y: event.clientY }, host: origin.host }
    return { type: 'float' }
  }
  const candidate = frontmostDragHost(candidates)
  const host = candidate && hosts.find(host => nameOf(host) === candidate.name)
  if (!candidate || !host || host.window.closed || !contains(candidate.contentBounds, point))
    return { type: 'invalid' }
  return documentHit(origin, host, {
    x: (point.x - candidate.contentBounds.x) / candidate.zoomFactor,
    y: (point.y - candidate.contentBounds.y) / candidate.zoomFactor,
  })
}
