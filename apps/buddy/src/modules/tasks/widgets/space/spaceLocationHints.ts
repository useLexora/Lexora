import type { LocalSpace } from '@buddy-shared/spaces/spaceApi'

export function spaceLocationHints(spaces: readonly LocalSpace[], localLabel: string): Map<string, string> {
  const hints = new Map<string, string>()
  for (const peers of Map.groupBy(spaces, space => space.name).values()) {
    if (peers.length < 2)
      continue
    for (const environment of Map.groupBy(peers, space => space.wsl?.distributionId).values()) {
      for (const space of environment) {
        const root = space.primaryDirectory?.root
        const home = space.wsl?.home
        const location = space.wsl?.distributionName ?? localLabel
        const path = home && root?.startsWith(`${home}/`) ? `~${root.slice(home.length)}` : root
        hints.set(space.id, environment.length > 1 && path ? path : location)
      }
    }
  }
  return hints
}
