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

export function connectionArt(node: ConnectionNode) {
  return node.kind === 'mobile' && node.tablet ? 'tablet' : node.kind
}
