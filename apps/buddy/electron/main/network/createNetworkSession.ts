import { randomUUID } from 'node:crypto'
import process from 'node:process'
import { session } from 'electron'

type NetworkPartition = 'lexora-proxy-resolver' | 'buddy-web-network' | 'buddy-web-render' | 'buddy-web-render-network'

export function createNetworkSession(partition: NetworkPartition) {
  const isolated = session.fromPartition(`${partition}:${randomUUID()}`, { cache: false })
  // Disabling spellcheck alone still starts a dictionary download per session.
  if (process.platform !== 'darwin')
    isolated.setSpellCheckerLanguages([])
  isolated.setSpellCheckerEnabled(false)
  return isolated
}
