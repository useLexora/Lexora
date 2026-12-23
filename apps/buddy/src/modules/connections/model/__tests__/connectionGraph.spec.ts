import type { ConnectionNode } from '../connectionGraph'
import { expect, it } from 'vitest'
import { branchLayout, connectionBranches, graphHeight } from '../connectionGraph'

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

it.each([5, 12, 80])('makes room for %i individual devices, their labels and the zoom controls', (count) => {
  const height = graphHeight(count, 508)
  if (count === 5)
    expect(height).toBe(508)
  const { point, iconHeight } = branchLayout(count, true, false, height)
  let bottom = 0
  for (let index = 0; index < count; index++) {
    const center = point(index).y * height
    expect(center - iconHeight! / 2).toBeGreaterThan(bottom)
    bottom = center + iconHeight! / 2 + 26
  }
  expect(bottom).toBeLessThan(height - 52)
})
