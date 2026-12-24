import type { BrowserInteractionHandler, BrowserPasswordInteraction, BrowserPrivateAccount, BrowserPrivateReply } from '../../../shared/browser/browserInteraction'
import type { BrowserPasswordAnswer } from '../../../shared/browser/browserPasswords'
import type { BrowserPasswords } from './BrowserPasswords'
import { BROWSER_INTERACTION_TIMEOUT_MS, canUseBrowserAccounts, matchesBrowserPrivateReply } from '../../../shared/browser/browserInteraction'

type Vault = Pick<BrowserPasswords, 'privateAccounts' | 'accountForOrigin' | 'watchAccount'>
interface Grant {
  id: string
  sessionId: string
  origin: string
  submit: boolean
  turn: object
  unwatch: () => void
}

export class BrowserPasswordGrant {
  #active?: Grant

  revoke() {
    this.#active?.unwatch()
    this.#active = undefined
  }

  async resolve(request: BrowserPasswordInteraction, vault?: Vault, turn?: object, selected?: BrowserPrivateAccount): Promise<BrowserPasswordAnswer | null> {
    if (!vault || !turn || !request.allowReuse || !canUseBrowserAccounts(request) || request.mode !== 'login') {
      this.revoke()
      return null
    }
    const { sessionId, origin } = request
    const submit = !!request.submit
    if (selected) {
      this.revoke()
      const unwatch = vault.watchAccount(selected.id, () => this.revoke())
      this.#active = { id: selected.id, sessionId, origin, submit, turn, unwatch }
    }
    const grant = this.#active
    if (!grant || grant.turn !== turn || grant.sessionId !== sessionId || grant.origin !== origin || grant.submit !== submit) {
      this.revoke()
      return null
    }
    const account = await vault.accountForOrigin(origin, grant.id).catch(() => null)
    if (this.#active !== grant)
      return null
    if (!account || (selected && selected.username !== account.username)) {
      this.revoke()
      return null
    }
    return { kind: 'login', ...account, submit, isCurrent: () => this.#active === grant }
  }
}

export class BrowserPasswordPrompt {
  readonly #controller = new AbortController()
  readonly #interact: BrowserInteractionHandler
  readonly #request: BrowserPasswordInteraction
  #local?: { reply: BrowserPrivateReply | null, accepted: Promise<boolean> }
  #accounts: BrowserPrivateAccount[] = []

  constructor(request: BrowserPasswordInteraction, interact: BrowserInteractionHandler) {
    this.#request = request
    this.#interact = interact
  }

  async wait(onReady: () => void, passwords?: Vault, grant?: BrowserPasswordGrant, turn?: object): Promise<BrowserPasswordAnswer | null> {
    const { signal } = this.#controller
    const timer = setTimeout(() => this.cancel(), BROWSER_INTERACTION_TIMEOUT_MS)
    const interaction = this.#request
    try {
      const vault = canUseBrowserAccounts(interaction) ? passwords : undefined
      const reused = await grant?.resolve(interaction, vault, turn)
      signal.throwIfAborted()
      if (reused)
        return reused
      const accounts = await vault?.privateAccounts(interaction.origin).catch(() => [])
      signal.throwIfAborted()
      this.#accounts = accounts ?? []
      const pending = this.#interact({ kind: 'request', interaction, accounts }, signal)
      onReady()
      const result = await pending
      signal.throwIfAborted()
      const local = this.#local
      if (local && (result.kind === 'local' || local.reply === null) && !await local.accepted)
        return null
      const reply = result.kind === 'local' ? local?.reply : result
      if (!reply || reply.kind === 'approved' || reply.kind === 'denied' || signal.aborted || !matchesBrowserPrivateReply(interaction, reply))
        return null
      if (reply.kind !== 'account')
        return reply.kind === 'password' && !reply.submit ? reply.password : reply
      const selected = this.#accounts.find(account => account.id === reply.id)
      if (!selected || !vault)
        return null
      if (reply.reuse) {
        const authorized = await grant?.resolve(interaction, vault, turn, selected)
        if (signal.aborted)
          grant?.revoke()
        return signal.aborted ? null : authorized ?? null
      }
      const account = await vault.accountForOrigin(interaction.origin, selected.id)
      if (signal.aborted || !account || account.username !== selected.username)
        return null
      if (interaction.mode === 'login')
        return { kind: 'login', ...account, submit: reply.submit }
      return reply.submit ? { kind: 'password', password: account.password, submit: true } : account.password
    }
    catch {
      return null
    }
    finally {
      clearTimeout(timer)
      this.cancel()
    }
  }

  async respond(answer: BrowserPasswordAnswer | null): Promise<boolean> {
    const { signal } = this.#controller
    if (this.#local || signal.aborted)
      return false
    const reply = typeof answer === 'string' ? { kind: 'password' as const, password: answer } : answer
    if (reply && (!matchesBrowserPrivateReply(this.#request, reply) || (reply.kind === 'account' && !this.#accounts.some(account => account.id === reply.id))))
      return false
    const { sessionId, requestId } = this.#request
    const accepted = this.#interact({ kind: 'local', sessionId, requestId, accept: reply !== null }, signal).then(result => result.kind === 'approved', () => false)
    this.#local = { reply, accepted }
    const ok = await accepted
    if (!ok)
      this.#local = undefined
    return ok
  }

  cancel() {
    this.#controller.abort()
    this.#local = undefined
    this.#accounts = []
  }
}
