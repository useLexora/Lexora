import type { PairedDevice } from '@buddy-shared/privateNetwork/management'
import type { WslDistribution } from '@buddy-shared/releases/workspaceRuntime'
import type { SshHost } from '@buddy-shared/spaces/linuxWorkspace'

export type ConnectionKind = 'mobile' | 'ssh' | 'wsl' | 'local' | 'runtime'
export type NodeStatus = 'active' | 'idle' | 'pending' | 'missing' | 'update' | 'error'

export type ConnectionNode = {
  id: string
  name: string
  description: string
  status: NodeStatus
} & (
  | { kind: 'local' }
  | { kind: 'runtime' }
  | { kind: 'mobile', device: PairedDevice, tablet: boolean, routeLabels: string[], relayNode?: string }
  | { kind: 'ssh', host: SshHost }
  | { kind: 'wsl', distribution: WslDistribution }
)

export interface Point { x: number, y: number }

export function connectionBranches(nodes: ConnectionNode[]) {
  const left = nodes.filter(node => node.kind === 'mobile')
  const right = nodes.filter(node => node.kind === 'ssh' || node.kind === 'wsl')
  return { left, right, rows: Math.max(left.length, right.length) }
}

const controlsHeight = 56
const minRowHeight = 86

export function graphHeight(rows: number, viewportHeight: number) {
  return Math.max(320, viewportHeight, rows * minRowHeight + controlsHeight)
}

export function nodeDragLimits(height: number, iconHeight: number) {
  return { top: (iconHeight / 2 + 8) / height, bottom: 1 - (iconHeight / 2 + 25 + controlsHeight) / height }
}

export function branchLayout(count: number, right: boolean, compact: boolean, height: number) {
  const x = right ? (compact ? 0.81 : 0.86) : (compact ? 0.18 : 0.143)
  const row = (height - controlsHeight) / Math.max(count, 1)
  const dense = count > 3 || (count === 3 && row < 116)
  const iconHeight = dense ? Math.min(92, row - 38) : undefined
  function point(index: number): Point {
    if (dense)
      return { x, y: ((index + 0.5) * row - 6) / height }
    if (count === 1)
      return { x, y: compact ? 0.22 : 0.466 }
    const top = count === 2 ? (compact ? 0.18 : 0.227) : 0.137
    const bottom = Math.min(count === 2 ? (compact ? 0.735 : 0.701) : 0.795, 0.915 - (controlsHeight + 32) / height)
    return { x, y: top + (bottom - top) * index / (count - 1) }
  }
  return { iconHeight, point }
}

const straightThreshold = 12

export function mobileRouteLayout(device: Point, hub: Point, tablet: boolean) {
  const dx = hub.x - device.x
  const dy = hub.y - device.y
  if (dx < Math.max(tablet ? 280 : 215, hub.x * 0.5))
    return null
  const straight = Math.abs(dy) < straightThreshold
  const ratio = (straight ? 0.4 : 0.36) + (tablet ? 0.05 : 0)
  return { x: dx * ratio, y: straight ? dy * ratio : 0, nodeWidth: dx * 0.44 }
}

export function connectionWire(start: Point, end: Point, incoming: boolean) {
  const dx = end.x - start.x
  const dy = end.y - start.y
  const joint = start.x + dx * (incoming ? 0.33 : 0.381)
  const radius = Math.min(46, Math.abs(dy) * 0.46, Math.abs(dx) * (incoming ? 0.08 : 0.24))
  const rx = Math.sign(dx) * radius
  const ry = Math.sign(dy) * radius
  if (Math.abs(dy) < straightThreshold)
    return `M${start.x} ${start.y} L${end.x} ${end.y}`
  return `M${start.x} ${start.y} H${joint - rx} Q${joint} ${start.y} ${joint} ${start.y + ry} V${end.y - ry} Q${joint} ${end.y} ${joint + rx} ${end.y} H${end.x}`
}
