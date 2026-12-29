import type { LinuxWorkspace } from '@buddy-shared/spaces/linuxWorkspace'
import type { LocalSpace } from '@buddy-shared/spaces/spaceApi'
import { linuxWorkspaceOf } from '@buddy-shared/spaces/linuxWorkspace'
import { sshHostName } from '@/platform/desktop/sshHostNames'

export interface LinuxTarget {
  kind: 'wsl' | 'ssh'
  id: string
  name: string
  binding?: string
}

export function linuxTarget(workspace: LinuxWorkspace): LinuxTarget {
  return 'alias' in workspace
    ? { kind: 'ssh', id: workspace.alias, name: sshHostName(workspace) }
    : { kind: 'wsl', id: workspace.distributionId, name: workspace.distributionName }
}

function environmentKey(space: LocalSpace) {
  const workspace = linuxWorkspaceOf(space)
  if (!workspace)
    return 'local'
  const { kind, id } = linuxTarget(workspace)
  return `${kind}:${id}`
}

export function spaceLocationHints(spaces: readonly LocalSpace[], localLabel: string): Map<string, string> {
  const hints = new Map<string, string>()
  for (const peers of Map.groupBy(spaces, space => space.name).values()) {
    if (peers.length < 2)
      continue
    for (const environment of Map.groupBy(peers, environmentKey).values()) {
      for (const space of environment) {
        const root = space.primaryDirectory?.root
        const workspace = linuxWorkspaceOf(space)
        const home = workspace?.home
        const location = workspace ? linuxTarget(workspace).name : localLabel
        const path = home && root?.startsWith(`${home}/`) ? `~${root.slice(home.length)}` : root
        hints.set(space.id, environment.length > 1 && path ? path : location)
      }
    }
  }
  return hints
}
