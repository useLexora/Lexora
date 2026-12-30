import type { ConnectionNode, Point } from './connectionGraph'
import { connectionArt, connectionBranches } from './connectionGraph'
import { slope } from './isometricGeometry'

// Coordinates are in grid units so a restored map can adapt to a resized window.
export interface ConnectionMapState {
  positions: Map<string, Point>
  viewport?: { offset: Point, zoom: number, progress: number, vertical: boolean }
}

export interface DeviceSlot extends Point {
  id: string
  parent?: string
  width: number
  height: number
  foot: number
  drift: number
}

const art = {
  local: { aspect: 485 / 356, foot: 0.96, width: 2.8 },
  runtime: { aspect: 187 / 195, foot: 0.79, width: 0.75 },
  mobile: { aspect: 196 / 360, foot: 0.96, width: 0.82 },
  tablet: { aspect: 1.6, foot: 0.94, width: 1.72 },
  ssh: { aspect: 360 / 316, foot: 0.83, width: 1.58 },
  wsl: { aspect: 1.2, foot: 0.86, width: 1.56 },
}

const visibleRows = 5
const rowOffsets = [[], [3], [-3, 3], [-3, 0, 3], [-5, -2, 2, 5]]

function branchPoint(index: number, count: number, right: boolean, vertical: boolean): Point {
  if (vertical) {
    const x = count === 1 ? (right ? 1 : -1) : (index ? 2 : -2)
    return { x, y: right ? 8 + Math.abs(x) % 2 : -6 - Math.abs(x) % 2 }
  }
  const y = count === 1 && right ? -3 : rowOffsets[count]?.[index] ?? index * 3 - 6
  const offset = Math.abs(y) % 2 ? 3 : 4
  return { x: right ? 4 + offset : -offset, y }
}

export function connectionLayout(nodes: ConnectionNode[], width: number, height: number) {
  const { left, right, rows } = connectionBranches(nodes)
  const vertical = height > width * 1.08 && rows <= 2
  const span = (count: number) => count === 0 ? 0 : count <= 2 ? 3 : 4
  const columns = vertical ? 7.6 : Math.max(9, 4 + span(left.length) + span(right.length) + 3.2)
  const extent = rows > 1 ? Math.abs(rowOffsets[rows]?.[0] ?? -6) : 1.5
  const depth = vertical
    ? 5 + (left.length ? 3.6 : 0) + (right.length ? 3 : 0)
    : Math.max(4, extent * 2 * slope + (rows > 2 ? 1.25 : 1.9))
  const step = Math.max(46, Math.min(width / columns, (height - 112) / depth, 96))
  const rise = step * slope
  const overflow = Math.max(0, rows - visibleRows) * 3 * rise
  const slots = new Map<string, DeviceSlot>()

  function add(node: ConnectionNode, point: Point, parent?: string, count = 0) {
    const image = art[connectionArt(node)]
    const size = count > 2 ? Math.min(step * 1.24, 3 * rise - 36) * image.aspect : step * image.width
    const w = Math.round(node.kind === 'local' && rows > 2 ? step * 2.46 : size)
    const h = Math.round(w / image.aspect)
    const drift = overflow - Math.max(0, count - visibleRows) * 3 * rise
    slots.set(node.id, { id: node.id, parent, x: point.x * step, y: point.y * rise, width: w, height: h, foot: h * image.foot, drift })
  }

  for (const node of nodes) {
    if (node.kind === 'local')
      add(node, { x: 0, y: 0 })
    else if (node.kind === 'runtime')
      add(node, vertical ? { x: 0, y: 4 } : { x: 4, y: 0 }, 'local')
  }
  for (const side of [left, right]) {
    side.forEach((node, index) => add(node, branchPoint(index, side.length, side === right, vertical), side === right ? 'runtime' : 'local', side.length))
  }

  const devices = [...slots.values()]
  const x0 = Math.min(...devices.map(n => n.x - Math.max(n.width / 2, step)))
  const x1 = Math.max(...devices.map(n => n.x + Math.max(n.width / 2, step)))
  const y0 = Math.min(...devices.map(n => n.y - n.foot))
  const y1 = Math.max(...devices.map(n => n.y + n.height - n.foot + n.drift - overflow))
  const center = { x: (x0 + x1) / 2, y: (y0 + y1) / 2 }
  return { slots, step, rise, width, height, center, overflow, vertical }
}

export type ConnectionLayout = ReturnType<typeof connectionLayout>
