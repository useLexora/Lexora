import { composerPathSeparator } from '@buddy-shared/conversation/composerReferencePath'

export function composerPathHints(paths: readonly string[]) {
  const hints = new Map<string, string>()
  const entries = [...new Set(paths)].map(path => ({ path, parts: path.split(composerPathSeparator(path)) }))
  for (const peers of Map.groupBy(entries, entry => entry.parts.at(-1)).values()) {
    if (peers.length < 2)
      continue
    for (const { path, parts } of peers) {
      let matches = peers
      let start = parts.length - 1
      while (start > 0 && matches.length > 1) {
        start--
        matches = matches.filter(peer => peer.parts.at(start - parts.length) === parts[start])
      }
      const parents = parts.slice(start, -1)
      const separator = composerPathSeparator(path)
      if (parents.length > 3)
        parents.splice(1, parents.length - 2, '…')
      hints.set(path, parents.join(separator) || separator)
    }
  }
  return hints
}
