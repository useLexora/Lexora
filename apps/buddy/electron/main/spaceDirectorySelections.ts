import type { LinuxWorkspace } from '../../shared/spaces/linuxWorkspace'
import { resolve } from 'node:path'
import { linuxWorkspaceKey } from '../../shared/spaces/linuxWorkspace'

const DEFAULT_SELECTION_TTL_MS = 30 * 60 * 1_000

export interface SpaceDirectorySelectionLedgerOptions {
  now?: () => number
  ttlMs?: number
}

export class SpaceDirectorySelectionLedger {
  readonly #tickets = new Map<string, { expiresAt: number, alias?: string }>()
  readonly #now: () => number
  readonly #ttlMs: number

  constructor(options: SpaceDirectorySelectionLedgerOptions = {}) {
    this.#now = options.now ?? Date.now
    this.#ttlMs = options.ttlMs ?? DEFAULT_SELECTION_TTL_MS
  }

  issue(root: string, workspace?: LinuxWorkspace): void {
    const now = this.#now()
    this.#prune(now)
    this.#tickets.set(selectionKey(root, workspace), { expiresAt: now + this.#ttlMs, alias: workspace && 'alias' in workspace ? workspace.alias : undefined })
  }

  includes(root: string, workspace: LinuxWorkspace): boolean {
    this.#prune(this.#now())
    return this.#tickets.has(selectionKey(root, workspace))
  }

  consume(root: string, workspace?: LinuxWorkspace): boolean {
    const now = this.#now()
    this.#prune(now)
    const key = selectionKey(root, workspace)
    if (!this.#tickets.delete(key))
      return false
    return true
  }

  consumeAll(roots: readonly string[], workspace?: LinuxWorkspace): boolean {
    this.#prune(this.#now())
    const keys = roots.map(root => selectionKey(root, workspace))
    if (new Set(keys).size !== keys.length || keys.some(key => !this.#tickets.has(key)))
      return false
    for (const key of keys)
      this.#tickets.delete(key)
    return true
  }

  revokeSsh(alias: string) {
    for (const [key, ticket] of this.#tickets) {
      if (ticket.alias === alias)
        this.#tickets.delete(key)
    }
  }

  #prune(now: number): void {
    for (const [root, { expiresAt }] of this.#tickets) {
      if (expiresAt <= now)
        this.#tickets.delete(root)
    }
  }
}

function selectionKey(root: string, workspace?: LinuxWorkspace): string {
  return workspace ? JSON.stringify([linuxWorkspaceKey(workspace), root]) : resolve(root)
}
