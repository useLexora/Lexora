import type { BrowserInteractionHandler, BrowserPasswordInteraction } from '../../../shared/browser/browserInteraction'
import type { BrowserPasswords } from './BrowserPasswords'
import { BROWSER_INTERACTION_TIMEOUT_MS, canUseBrowserAccounts } from '../../../shared/browser/browserInteraction'

export class BrowserPasswordPrompt {
  readonly #controller = new AbortController()
  readonly #interact: BrowserInteractionHandler
  readonly #request: BrowserPasswordInteraction
  #local?: { password: string | null, accepted: Promise<boolean> }

  constructor(request: BrowserPasswordInteraction, interact: BrowserInteractionHandler) {
    this.#request = request
    this.#interact = interact
  }

  async wait(onReady: () => void, passwords?: Pick<BrowserPasswords, 'privateAccounts' | 'passwordForAccount'>): Promise<string | null> {
    const { signal } = this.#controller
    const timer = setTimeout(() => this.cancel(), BROWSER_INTERACTION_TIMEOUT_MS)
    const interaction = this.#request
    try {
      const vault = canUseBrowserAccounts(interaction) ? passwords : undefined
      const accounts = await vault?.privateAccounts(interaction.origin).catch(() => [])
      signal.throwIfAborted()
      const pending = this.#interact({ kind: 'request', interaction, accounts }, signal)
      onReady()
      const result = await pending
      signal.throwIfAborted()
      if (result.kind === 'password')
        return result.password
      if (result.kind === 'account' && vault && accounts?.some(account => account.id === result.id)) {
        const password = await vault.passwordForAccount(interaction.origin, result.id)
        return signal.aborted ? null : password
      }
      if (this.#local && (result.kind === 'local' || this.#local.password === null)) {
        const accepted = await this.#local.accepted
        if (accepted && result.kind === 'local' && !signal.aborted)
          return this.#local.password
      }
      return null
    }
    catch {
      return null
    }
    finally {
      clearTimeout(timer)
      this.cancel()
    }
  }

  async respond(password: string | null): Promise<boolean> {
    const { signal } = this.#controller
    if (this.#local || signal.aborted)
      return false
    const { sessionId, requestId } = this.#request
    const accepted = this.#interact({ kind: 'local', sessionId, requestId, accept: password !== null }, signal).then(result => result.kind === 'approved', () => false)
    this.#local = { password, accepted }
    return accepted
  }

  cancel() {
    this.#controller.abort()
    this.#local = undefined
  }
}
