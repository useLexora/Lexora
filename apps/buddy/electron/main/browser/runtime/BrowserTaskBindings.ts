import type { BrowserPageOwner, BrowserSource, BrowserWorkspaceParams } from '../../../../shared/browser/session'
import type { NetworkAuthorizer } from '../../../../shared/network/networkAuthorization'
import { sameBrowserExecution } from '../../../../shared/browser/session'
import { BrowserHostError } from '../BrowserHostError'

export function workspaceKey(conversationId: string, owner: BrowserPageOwner) {
  return JSON.stringify([conversationId, owner.turn?.branchId, owner.buddyId])
}

export interface BrowserTurn extends BrowserPageOwner {
  conversationId: string
  authorize?: NetworkAuthorizer
  allowUserTabs?: boolean
  readonly blockedSources: Set<BrowserSource>
  lifetime: AbortController
}

export function assertSourceAllowed(turn: BrowserTurn, source: BrowserSource) {
  if (turn.blockedSources.has(source))
    throw new BrowserHostError('BROWSER_TARGET_UNAUTHORIZED', 'This browser source is unavailable for the rest of this turn')
}

export class BrowserTaskBindings {
  readonly #active = new Map<string, BrowserTurn>()

  begin({ conversationId, owner, allowUserTabs }: Extract<BrowserWorkspaceParams, { action: 'begin' }>, authorize?: NetworkAuthorizer) {
    const key = workspaceKey(conversationId, owner)
    const active = this.#active.get(key)
    if (active) {
      if (!sameBrowserExecution(active, owner) || !!active.allowUserTabs !== !!allowUserTabs)
        throw new BrowserHostError('BROWSER_IN_USE', 'Browser workspace is busy')
      return
    }
    this.#active.set(key, { ...owner, conversationId, authorize, allowUserTabs, blockedSources: new Set(), lifetime: new AbortController() })
  }

  revokeSource(source: BrowserSource) {
    for (const turn of this.#active.values())
      turn.blockedSources.add(source)
  }

  get(conversationId: string, owner: BrowserPageOwner) {
    const turn = this.#active.get(workspaceKey(conversationId, owner))
    return sameBrowserExecution(turn, owner) ? turn : undefined
  }

  require(conversationId: string, owner: BrowserPageOwner) {
    const turn = this.get(conversationId, owner)
    if (!turn)
      throw new BrowserHostError('BROWSER_CONTROL_REQUIRED', 'Browser execution is no longer active')
    return turn
  }

  interactive(conversationId: string, owner: BrowserPageOwner) {
    const turn = this.require(conversationId, owner)
    if (!turn.allowUserTabs)
      throw new BrowserHostError('BROWSER_CONTROL_REQUIRED', 'User tabs require an interactive task')
    return turn
  }

  finish(conversationId: string, owner: BrowserPageOwner) {
    const turn = this.get(conversationId, owner)
    if (!turn)
      return false
    this.#active.delete(workspaceKey(conversationId, owner))
    turn.lifetime.abort()
    return true
  }

  clear() {
    const turns = [...this.#active.values()]
    this.#active.clear()
    for (const turn of turns)
      turn.lifetime.abort()
  }
}
