import type { Point } from './connectionGraph'
import type { DeviceSlot } from './connectionLayout'

export const slope = 1 / Math.sqrt(3)

export function deviceOrigin(slot: DeviceSlot, point: Point) {
  return { x: point.x - slot.width / 2, y: point.y - slot.foot }
}

export function dropPoint(device: DeviceSlot, others: DeviceSlot[], step: number, scale: number, free: boolean) {
  function available(point: Point) {
    const top = point.y - device.foot
    return !others.some(n => n.id !== device.id
      && Math.abs(n.x - point.x) < (n.width + device.width) / 2 + 12
      && top < n.y - n.foot + n.height + 30
      && n.y - n.foot < top + device.height + 30)
  }
  let closest: Point | undefined
  if (!free) {
    const rise = step * slope
    let distance = Math.min(32 / scale, 0.39 * step)
    const col = Math.round(device.x / step)
    for (let x = col - 1; x <= col + 1; x++) {
      const y = Math.round((device.y / rise - x) / 2) * 2 + x
      const point = { x: x * step, y: y * rise }
      const d = Math.hypot(device.x - point.x, device.y - point.y)
      if (d < distance && available(point)) {
        distance = d
        closest = point
      }
    }
  }
  return closest ?? (available(device) ? { x: device.x, y: device.y } : undefined)
}

interface Segment {
  start: Point
  end: Point
  gradient: number
  intercept: number
}

function segment(start: Point, end: Point): Segment {
  const gradient = (end.y > start.y) === (end.x > start.x) ? slope : -slope
  return { start, end, gradient, intercept: start.y - gradient * start.x }
}

function intersects({ start, end, gradient, intercept }: Segment, box: DeviceSlot) {
  const left = box.x - box.width / 2 - 4
  const right = box.x + box.width / 2 + 4
  const x0 = Math.max(left, Math.min(start.x, end.x))
  const x1 = Math.min(right, Math.max(start.x, end.x))
  if (x0 > x1)
    return false
  const y0 = gradient * x0 + intercept
  const y1 = gradient * x1 + intercept
  const top = box.y - box.foot
  return Math.min(y0, y1) < top + box.height + 30 && Math.max(y0, y1) > top - 4
}

function paths(start: Point, end: Point) {
  const dx = end.x - start.x
  const dy = (end.y - start.y) / slope
  const u = (dx + dy) / 2
  const v = (dx - dy) / 2
  if (Math.min(Math.abs(u), Math.abs(v)) < 0.01)
    return [[start, end]]
  const at = (a: number, b: number) => ({ x: start.x + a + b, y: start.y + (a - b) * slope })
  const options = [[start, at(u, 0), end], [start, at(0, v), end]]
  for (const t of [0.5, 0.33, 0.67]) {
    options.push([start, at(u * t, 0), at(u * t, v), end], [start, at(0, v * t), at(u, v * t), end])
  }
  return options
}

function branchOutlet(source: DeviceSlot, target: DeviceSlot, others: DeviceSlot[], step: number): Point {
  const point = { x: source.x, y: source.y }
  if (target.id === 'runtime' || others.filter(n => n.parent === source.id && n.id !== 'runtime').length < 2)
    return point
  const rows = (target.y - source.y) / (step * slope)
  if (rows > 4)
    point.y += Math.min(10, (source.height - source.foot) * 0.65)
  else if (rows < -4)
    point.y -= Math.min(10, source.height * 0.14)
  else if (Math.abs(rows) < 1.5)
    point.x += Math.sign(target.x - source.x) * source.width * 0.17
  return point
}

function overlap(line: Segment, other: Segment) {
  const left = Math.max(Math.min(line.start.x, line.end.x), Math.min(other.start.x, other.end.x))
  const right = Math.min(Math.max(line.start.x, line.end.x), Math.max(other.start.x, other.end.x))
  if (line.gradient === other.gradient)
    return Math.abs(line.intercept - other.intercept) < 4 ? Math.max(0, right - left) * 6 : 0
  const x = (line.intercept - other.intercept) / (other.gradient - line.gradient)
  return x > left + 2 && x < right - 2 ? 120 : 0
}

export function connectionRoutes(devices: Map<string, DeviceSlot>, step: number) {
  const occupied: Segment[] = []
  const routes = new Map<string, { outlet: Point, vertices: Point[] }>()
  const all = [...devices.values()]
  for (const device of all) {
    const source = device.parent && devices.get(device.parent)
    if (!source)
      continue
    const obstacles = all.filter(n => n !== device && n !== source)
    const dx = device.x - source.x
    const outlet = branchOutlet(source, device, obstacles, step)
    const candidates = paths(outlet, device).map((points) => {
      const segments = points.slice(1).map((point, i) => segment(points[i]!, point))
      let score = segments.length * step * 0.3
      if ((points[1]!.x - source.x) * Math.sign(dx) < -source.width / 3)
        score += step * 2
      if ((device.x - points.at(-2)!.x) * Math.sign(dx) < -device.width / 3)
        score += step * 3
      for (const line of segments) {
        score += Math.abs(line.start.x - line.end.x)
        if (obstacles.some(box => intersects(line, box)))
          score += 20 * step
        for (const prev of occupied)
          score += overlap(line, prev)
      }
      return { points, segments, score }
    })
    const best = candidates.reduce((a, b) => a.score <= b.score + 0.01 ? a : b)
    occupied.push(...best.segments)
    routes.set(device.id, { outlet, vertices: best.points.slice(1, -1) })
  }
  return routes
}
