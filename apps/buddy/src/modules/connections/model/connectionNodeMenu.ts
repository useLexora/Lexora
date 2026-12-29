import type { LocalSpace } from '@buddy-shared/spaces/spaceApi'
import type { DeviceTerminalTarget } from '@buddy-shared/terminal/desktopTerminal'
import type { ConnectionNode } from './connectionGraph'
import { linuxWorkspaceKey } from '@buddy-shared/spaces/linuxWorkspace'

export type ActionableConnectionNode = Extract<ConnectionNode, { kind: 'local' | 'ssh' | 'wsl' }>

export function isActionableConnectionNode(node: ConnectionNode): node is ActionableConnectionNode {
  return node.kind === 'local' || node.kind === 'ssh' || node.kind === 'wsl'
}

async function matchingNodeSpaces(node: Exclude<ActionableConnectionNode, { kind: 'local' }>, spaces: readonly LocalSpace[]) {
  const active = spaces.filter(space => !space.revokedAt && space.primaryDirectory && !space.primaryDirectory.revokedAt)
  if (node.kind === 'wsl')
    return active.filter(space => space.wsl?.distributionId === node.distribution.id)

  const candidates = active.filter(space => space.ssh?.alias === node.host.alias)
  for (const [key, group] of Map.groupBy(candidates, space => linuxWorkspaceKey(space.ssh!))) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key))
    if (new Uint8Array(digest).toHex() === node.host.binding)
      return group
  }
  return []
}

export function nodeTerminalTarget(node: ActionableConnectionNode): DeviceTerminalTarget {
  if (node.kind === 'local')
    return { kind: 'local' }
  if (node.kind === 'ssh')
    return { kind: 'ssh', alias: node.host.alias, binding: node.host.binding }
  return { kind: 'wsl', distributionId: node.distribution.id }
}

export type ConnectionSpaceTarget
  = | { kind: 'ssh', id: string, name: string, binding: string }
    | { kind: 'wsl', id: string, name: string }

export type ConnectionTaskPlan
  = | { kind: 'open', spaceId: string | null }
    | { kind: 'createSpace', target: ConnectionSpaceTarget }
    | { kind: 'chooseSpace', spaces: readonly LocalSpace[], target: ConnectionSpaceTarget }

export async function planNodeNewTask(node: ActionableConnectionNode, spaces: readonly LocalSpace[]): Promise<ConnectionTaskPlan> {
  if (node.kind === 'local')
    return { kind: 'open', spaceId: null }
  const target = node.kind === 'ssh'
    ? { kind: 'ssh' as const, id: node.host.alias, name: node.name, binding: node.host.binding }
    : { kind: 'wsl' as const, id: node.distribution.id, name: node.name }
  const matched = await matchingNodeSpaces(node, spaces)
  if (!matched.length)
    return { kind: 'createSpace', target }
  if (matched.length === 1)
    return { kind: 'open', spaceId: matched[0]!.id }
  return { kind: 'chooseSpace', spaces: matched, target }
}
