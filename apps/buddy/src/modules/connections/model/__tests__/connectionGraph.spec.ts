import type { ConnectionNode } from '../connectionGraph'
import { expect, it } from 'vitest'
import { connectionBranches } from '../connectionGraph'
import { connectionLayout } from '../connectionLayout'
import { connectionRoutes, dropPoint, slope } from '../isometricGeometry'

function branch(kind: 'ssh' | 'wsl' | 'mobile', count: number) {
  return Array.from({ length: count }, (_, i): ConnectionNode => {
    const id = `${kind}:${i}`
    const base = { id, name: id, description: '', status: 'idle' as const }
    if (kind === 'ssh')
      return { ...base, kind, host: { alias: `host-${i}`, binding: String(i).padStart(64, '0'), enabled: false, available: true } }
    if (kind === 'wsl')
      return { ...base, kind, distribution: { id, name: id } }
    return { ...base, kind, tablet: false, routeLabels: [], device: { deviceId: id, name: id, state: 'active', grantGeneration: '1', createdAt: '', confirmedAt: null, lastSeenAt: null, expiresAt: '', absoluteExpiresAt: '', routes: [] } }
  })
}

it('keeps all phones, hosts and distributions in their original order on one map', () => {
  const mobile = branch('mobile', 12)
  const remote = [...branch('ssh', 5), ...branch('wsl', 2)]
  expect(connectionBranches([...mobile, ...remote])).toEqual({ left: mobile, right: remote, rows: 12 })
  expect(connectionBranches([...mobile.slice(0, 2), ...remote])).toEqual({ left: mobile.slice(0, 2), right: remote, rows: 7 })
})

const hubs: ConnectionNode[] = [
  { id: 'local', name: 'Desktop', description: '', status: 'active', kind: 'local' },
  { id: 'runtime', name: 'Runtime', description: '', status: 'missing', kind: 'runtime' },
]

it.each([5, 12, 80])('makes room for %i devices, captions and controls while retaining both hubs', (count) => {
  const scene = connectionLayout([...hubs, ...branch('mobile', 2), ...branch('ssh', count)], 740, 508)
  const hosts = [...scene.slots.values()].filter(slot => slot.parent === 'runtime')
  expect(hosts).toHaveLength(count)
  expect(scene.slots.get('local')!.drift).toBe(scene.overflow)
  expect(scene.slots.get('mobile:1')!.drift).toBe(scene.overflow)
  let bottom = 0
  for (const slot of hosts) {
    const top = slot.y - slot.foot - scene.center.y + scene.height / 2 - 32
    expect(top).toBeGreaterThan(bottom)
    bottom = top + slot.height + 26
  }
  expect(bottom - scene.overflow).toBeLessThan(scene.height - 52)
})

it.each([[1200, 740], [490, 800]])('routes every segment at 30 degrees before and after free dragging at %i × %i', (width, height) => {
  const { slots, step } = connectionLayout([...hubs, ...branch('mobile', 1), ...branch('ssh', 2)], width, height)
  for (const delta of [0, 37]) {
    slots.get('local')!.x += delta
    const routes = connectionRoutes(slots, step)
    expect(routes.size).toBe(4)
    for (const [id, { outlet, vertices }] of routes) {
      const end = slots.get(id)!
      let prev = outlet
      for (const point of [...vertices, end]) {
        expect(Math.abs(point.y - prev.y)).toBeCloseTo(Math.abs(point.x - prev.x) * slope)
        prev = point
      }
    }
  }
})

it('fans dense branches out inside the runtime artwork without merging into the host link', () => {
  const { slots, step } = connectionLayout([...hubs, ...branch('ssh', 5)], 980, 508)
  const runtime = slots.get('runtime')!
  const routes = connectionRoutes(slots, step)
  const first = routes.get('ssh:0')!.outlet
  const last = routes.get('ssh:4')!.outlet
  expect(first.y).toBeLessThan(runtime.y)
  expect(last.y).toBeGreaterThan(runtime.y)
  expect(last.y).toBeLessThan(runtime.y + runtime.height - runtime.foot)
  expect(routes.get('ssh:2')!.outlet.x).toBeGreaterThan(runtime.x)
})

it('snaps the ground contact, honors free movement and refuses occupied positions', () => {
  const { slots, step, rise } = connectionLayout(hubs, 1000, 650)
  const device = { ...slots.get('local')!, x: -step + 3, y: rise + 1 }
  const others = [...slots.values()]
  expect(dropPoint(device, others, step, 1, false)).toEqual({ x: -step, y: rise })
  expect(dropPoint(device, others, step, 1, true)).toEqual({ x: device.x, y: device.y })
  expect(dropPoint({ ...device, x: step * 4, y: 0 }, others, step, 1, false)).toBeUndefined()
})
