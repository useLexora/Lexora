import type { BrowserPrivateReply } from '../../../shared/browser/browserInteraction'
import type { PasswordChange, PasswordChangeResult, PasswordCommand, PasswordReply, SavedAccount } from '../../../shared/browser/browserPasswords'
import type { CredentialVault } from '../secrets/CredentialVault'
import type { BrowserHost } from './BrowserHost'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { matchesBrowserPrivateReply } from '../../../shared/browser/browserInteraction'
import { passwordOriginSchema, savedAccountSchema } from '../../../shared/browser/browserPasswords'

const dataSchema = z.object({
  version: z.literal(1),
  enabled: z.boolean(),
  lock: z.object({ salt: z.hex().length(32), hash: z.hex().length(64) }).strict().optional(),
  accounts: z.array(savedAccountSchema.extend({ profileId: z.uuid().optional(), password: z.string().min(1).max(4096) })),
  never: z.array(z.object({ profileId: z.uuid().optional(), origin: passwordOriginSchema }).strict()).optional(),
}).strict().transform(({ lock: _legacyLock, ...data }) => data)
type Data = z.infer<typeof dataSchema>
type Save = Extract<PasswordChange, { action: 'save' }>
type Target = Pick<SavedAccount, 'origin'>

function matches(a: Data['accounts'][number], b: Target) {
  return a.origin === b.origin && !a.profileId
}

export class BrowserPasswords {
  readonly #vault: Pick<CredentialVault, 'read' | 'write'>
  readonly #grants = new Map<string, Set<() => void>>()
  readonly #onAutofillChanged?: () => void
  #queue = Promise.resolve()

  constructor(vault: Pick<CredentialVault, 'read' | 'write'>, onAutofillChanged?: () => void) {
    this.#vault = vault
    this.#onAutofillChanged = onAutofillChanged
  }

  execute(host: BrowserHost, input: PasswordCommand) {
    const next = this.#queue.then(async () => {
      if (input.action !== 'respond')
        return this.manage(input)
      const { sessionId, requestId } = input.reply
      const state = host.getState(sessionId)
      const request = state.passwordRequest
      if (!request || request.id !== requestId)
        return 'expired'
      const reply = input.reply
      if (reply.choice === 'input') {
        if (!matchesBrowserPrivateReply(request, reply.reply))
          return 'expired'
        return await host.respondToPassword(sessionId, requestId, reply.reply) ? 'ok' : 'expired'
      }
      if (state.profileMode !== 'default' || (state.security.kind !== 'secure' && state.security.kind !== 'local') || !passwordOriginSchema.safeParse(request.origin).success)
        return 'expired'
      const { mode, submit } = reply
      const answer: BrowserPrivateReply = reply.choice === 'use'
        ? { kind: 'account', mode, id: reply.id, reuse: reply.reuse, submit }
        : mode === 'login'
          ? { kind: 'login', username: reply.username, password: reply.password, submit }
          : { kind: 'password', password: reply.password, submit }
      if (!matchesBrowserPrivateReply(request, answer))
        return 'expired'
      if (reply.choice === 'use')
        return await host.respondToPassword(sessionId, requestId, answer) ? 'ok' : 'expired'
      return this.respond({ origin: request.origin }, reply, () => {
        const current = host.getState(sessionId)
        return current.pageId === state.pageId && current.documentVersion === state.documentVersion
          && current.controlEpoch === state.controlEpoch && current.profileMode === 'default' && current.security.kind === state.security.kind
          && current.passwordRequest?.id === requestId && current.passwordRequest.origin === request.origin
          && host.respondToPassword(sessionId, requestId, answer)
      })
    })
    this.#queue = next.then(() => {}, () => {})
    return next
  }

  async privateAccounts(origin: string) {
    if (!passwordOriginSchema.safeParse(origin).success)
      return []
    const data = await this.#read()
    return data.accounts.filter(account => matches(account, { origin })).slice(0, 100).map(({ id, username }) => ({ id, username }))
  }

  async accountForOrigin(origin: string, id: string) {
    if (!passwordOriginSchema.safeParse(origin).success)
      return null
    const data = await this.#read()
    const account = data.accounts.find(item => item.id === id && matches(item, { origin }))
    return account ? { username: account.username, password: account.password } : null
  }

  async passwordForAccount(origin: string, id: string) {
    return (await this.accountForOrigin(origin, id))?.password ?? null
  }

  watchAccount(id: string, revoke: () => void) {
    const group = this.#grants.get(id) ?? new Set<() => void>()
    group.add(revoke)
    if (!this.#grants.has(id)) {
      this.#grants.set(id, group)
      this.#onAutofillChanged?.()
    }
    return () => {
      if (group.delete(revoke) && !group.size) {
        this.#grants.delete(id)
        this.#onAutofillChanged?.()
      }
    }
  }

  #revoke(id: string) {
    this.#grants.get(id)?.forEach(revoke => revoke())
  }

  async #read(): Promise<Data> {
    const value = await this.#vault.read('browser', 'accounts')
    return value === null ? { version: 1, enabled: true, accounts: [] } : dataSchema.parse(value)
  }

  async #write(data: Data): Promise<PasswordChangeResult> {
    await this.#vault.write('browser', 'accounts', dataSchema.parse(data))
    return 'ok'
  }

  #save(data: Data, input: Save): PasswordChangeResult {
    const account = data.accounts.find(entry => entry.id === input.id)
    if (input.id && (!account || !matches(account, input)))
      return 'expired'
    if (data.accounts.some(entry => entry !== account && matches(entry, input) && entry.username === input.username))
      return 'duplicate'
    const { origin, username, password = account?.password } = input
    if (!password)
      return 'expired'
    if (account) {
      this.#revoke(account.id)
      Object.assign(account, { username, password })
    }
    else {
      data.accounts.push({ id: randomUUID(), origin, username, password })
    }
    return 'ok'
  }

  async manage(input: Exclude<PasswordCommand, { action: 'respond' }>) {
    if (input.action === 'revoke') {
      this.#revoke(input.id)
      return 'ok'
    }
    const data = await this.#read()
    switch (input.action) {
      case 'list':
        return data.accounts.filter(account => !account.profileId && (!input.origin || input.origin === account.origin))
          .map(({ id, username, origin }) => ({ id, username, origin }))
      case 'settings':
        return { enabled: data.enabled, ...(this.#grants.size && { authorized: [...this.#grants.keys()] }) }
      case 'enable':
        data.enabled = input.enabled
        break
      case 'save': {
        const result = this.#save(data, input)
        if (result !== 'ok')
          return result
        break
      }
      case 'reveal': {
        const account = data.accounts.find(item => !item.profileId && item.id === input.id)
        return account ? { result: 'ok', password: account.password } : { result: 'expired' }
      }
      case 'remove': {
        const index = data.accounts.findIndex(item => !item.profileId && item.id === input.id)
        if (index === -1)
          return 'expired'
        this.#revoke(input.id)
        data.accounts.splice(index, 1)
        break
      }
    }
    return this.#write(data)
  }

  async respond(target: Target, input: Exclude<PasswordReply, { choice: 'input' }>, accept: (password: string) => boolean | Promise<boolean>): Promise<PasswordChangeResult> {
    if (!passwordOriginSchema.safeParse(target.origin).success)
      return 'expired'
    const data = await this.#read()
    if (input.choice === 'use') {
      const account = data.accounts.find(item => item.id === input.id && matches(item, target))
      return account && await accept(account.password) ? 'ok' : 'expired'
    }
    if (!data.enabled)
      return 'expired'
    const result = this.#save(data, { ...input, ...target, action: 'save' })
    if (result !== 'ok')
      return result
    if (!await accept(input.password))
      return 'expired'
    return this.#write(data).catch(() => 'not-saved' as const)
  }
}
