import type { BrowserInteractionResult, BrowserPasswordInteraction } from '../../../../shared/browser/browserInteraction'
import type { SavedAccount } from '../../../../shared/browser/browserPasswords'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { createTemporaryDirectory } from '@buddy-tests/temporaryDirectories'
import { describe, expect, it, vi } from 'vitest'
import { passwordCommandSchema } from '../../../../shared/browser/browserPasswords'
import { createCredentialVault } from '../../secrets/CredentialVault'
import { BrowserPasswordGrant, BrowserPasswordPrompt } from '../BrowserPasswordPrompt'
import { BrowserPasswords } from '../BrowserPasswords'
import { createFixture } from './browserHostFixture'

const origin = 'https://example.test'
const input = { action: 'save', origin, username: 'tester', password: 'test-only-value' } as const
const request = { sessionId: randomUUID(), requestId: randomUUID() }

async function setup(available = true, onAutofillChanged?: () => void) {
  const root = await createTemporaryDirectory('browser-passwords-')
  const values = new Map<string, string>()
  const vault = createCredentialVault({
    buddyHome: join(root, 'buddy'),
    cipher: {
      available: () => available,
      encrypt(value) {
        const id = randomUUID()
        values.set(id, value)
        return Buffer.from(id)
      },
      decrypt: key => values.get(key.toString())!,
    },
  })
  const { host } = createFixture()
  return { passwords: new BrowserPasswords(vault, onAutofillChanged), host, vault, root }
}

describe('browser passwords', () => {
  it('shares regular browsing storage across tasks but keeps private tabs isolated', () => {
    const { host } = createFixture()
    const partition = (id: string) => host.getGuestDescriptor(id).partition
    const regular = partition(host.ensureSession('a').sessionId)
    expect(partition(host.ensureSession('b').sessionId)).toBe(regular)
    const extra = host.ensureSession(null, 'extra', 'a')
    expect(partition(extra.sessionId)).toBe(regular)
    expect(host.manualTabTask(extra.sessionId)).toBe('a')
    expect(partition(host.ensureSession(null, 'incognito:one').sessionId)).not.toBe(regular)
    host.dispose()
  })

  it('rejects insecure origins and never falls back to plaintext when secure storage is unavailable', async () => {
    const { passwords, host, root } = await setup(false)
    for (const bad of ['http://example.test', 'https://a@example.test', `${origin}/path`, `${origin}?secret`])
      expect(passwordCommandSchema.safeParse({ ...input, origin: bad }).success).toBe(false)
    await expect(passwords.execute(host, input)).rejects.toThrow()
    expect(await readdir(root, { recursive: true })).toEqual([])
    host.dispose()
  })

  it('keeps legacy accounts, preferences and exclusions on the first write without the obsolete lock', async () => {
    const { host, passwords, vault } = await setup()
    const id = randomUUID()
    const account = { id, origin, username: input.username, password: input.password }
    const legacy = {
      version: 1,
      enabled: false,
      accounts: [account],
      never: [{ origin: 'https://other.test' }],
      lock: { salt: '0'.repeat(32), hash: '1'.repeat(64) },
    }
    await vault.write('browser', 'accounts', legacy)
    expect(await passwords.manage({ action: 'settings' })).toMatchObject({ enabled: false })
    expect(await passwords.privateAccounts(origin)).toEqual([{ id, username: input.username }])
    expect(await passwords.passwordForAccount(origin, id)).toBe(input.password)
    expect(await vault.read('browser', 'accounts')).toEqual(legacy)
    expect(await passwords.manage({ action: 'enable', enabled: true })).toBe('ok')
    expect(await vault.read('browser', 'accounts')).toEqual({ version: 1, enabled: true, accounts: [account], never: legacy.never })
    host.dispose()
  })

  it('serializes changes, lists metadata only and preserves the secret on a username-only edit', async () => {
    const { host, passwords, vault } = await setup()
    expect(await Promise.all([passwords.execute(host, input), passwords.execute(host, { ...input, username: 'other' })])).toEqual(['ok', 'ok'])
    const manager = new BrowserPasswords(vault)
    const list = await manager.manage({ action: 'list', origin }) as SavedAccount[]
    expect(list).toHaveLength(2)
    const id = list[0]!.id
    expect(list[0]).toEqual({ origin, username: 'tester', id })
    expect(await manager.manage({ action: 'list', origin: 'https://other.test' })).toEqual([])
    const rename = { action: 'save', id, origin, username: 'edited' } as const
    expect(passwordCommandSchema.safeParse({ ...rename, id: undefined }).success).toBe(false)
    expect(await manager.manage({ ...rename, origin: 'https://other.test' })).toBe('expired')
    expect(await manager.manage({ ...rename, username: 'other' })).toBe('duplicate')
    expect(await manager.manage(rename)).toBe('ok')
    expect(await manager.accountForOrigin(origin, id)).toEqual({ username: 'edited', password: input.password })
    expect(await manager.manage({ ...input, id, password: 'updated' })).toBe('ok')
    expect(await manager.manage({ action: 'reveal', id })).toEqual({ result: 'ok', password: 'updated' })
    const fills: string[] = []
    const accept = (password: string) => !!fills.push(password)
    const use = { ...request, choice: 'use', id } as const
    expect(await manager.respond({ origin: `${origin}.other` }, use, accept)).toBe('expired')
    expect(await manager.respond({ origin }, use, accept)).toBe('ok')
    expect(fills).toEqual(['updated'])
    expect(await manager.manage({ action: 'remove', id })).toBe('ok')
    expect(await manager.respond({ origin }, use, accept)).toBe('expired')
    host.dispose()
  })

  it('shares only exact-origin account references and resolves them at the host after approval', async () => {
    const { passwords, host } = await setup()
    await passwords.manage(input)
    const [account] = await passwords.privateAccounts(origin)
    expect(account).toEqual({ id: expect.any(String), username: input.username })
    expect(await passwords.passwordForAccount(`${origin}:8443`, account!.id)).toBeNull()
    const interaction = { ...request, kind: 'password', origin, privateMode: false } as const
    const messages: unknown[] = []
    const choose = async (message: unknown) => {
      messages.push(message)
      return { kind: 'account' as const, id: account!.id }
    }
    const prompt = new BrowserPasswordPrompt(interaction, choose)
    expect(await prompt.wait(() => {}, passwords)).toBe(input.password)
    expect(messages).toEqual([{ kind: 'request', interaction, accounts: [account] }])
    const certificate = { kind: 'certificate', origin, error: 'ERR_CERT_DATE_INVALID', fingerprint: 'AB'.repeat(32) } as const
    for (const override of [{ privateMode: true }, { origin: 'http://example.test' }, { certificate }]) {
      const restricted = new BrowserPasswordPrompt({ ...interaction, ...override }, choose)
      expect(await restricted.wait(() => {}, passwords)).toBeNull()
    }
    expect(messages.slice(1).every(message => !JSON.stringify(message).includes(account!.id))).toBe(true)
    const deleted = new BrowserPasswordPrompt(interaction, async () => {
      await passwords.manage({ action: 'remove', id: account!.id })
      return { kind: 'account', id: account!.id }
    })
    expect(await deleted.wait(() => {}, passwords)).toBeNull()
    host.dispose()
  })

  it('accepts a private answer at three minutes and closes the request at five minutes', async () => {
    vi.useFakeTimers()
    try {
      for (const elapsed of [180_000, 300_000]) {
        const ready = Promise.withResolvers<void>()
        const interaction = { ...request, kind: 'password', origin, privateMode: false } as const
        const answer = Promise.withResolvers<BrowserInteractionResult>()
        const prompt = new BrowserPasswordPrompt(interaction, async (_, signal) => {
          signal.addEventListener('abort', () => answer.resolve({ kind: 'denied' }), { once: true })
          return answer.promise
        })
        const wait = prompt.wait(ready.resolve)
        await ready.promise
        await vi.advanceTimersByTimeAsync(elapsed)
        answer.resolve({ kind: 'password', password: input.password })
        expect(await wait).toBe(elapsed === 180_000 ? input.password : null)
      }
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('keeps consent scoped to one saved login, origin, tab, turn and submit intent, with immediate revocation', async () => {
    const { passwords, host } = await setup()
    await passwords.manage(input)
    const [account] = await passwords.privateAccounts(origin)
    const interaction = { ...request, kind: 'password', mode: 'login', origin, privateMode: false, allowReuse: true } as const
    const grant = new BrowserPasswordGrant()
    const turn = {}
    let prompts = 0
    function ask(change: Partial<BrowserPasswordInteraction> = {}, owner = turn, reuse = true) {
      const prompt = new BrowserPasswordPrompt({ ...interaction, ...change, requestId: randomUUID() }, async () => {
        prompts++
        return { kind: 'account', id: account!.id, mode: 'login', reuse }
      })
      return prompt.wait(() => {}, passwords, grant, owner)
    }
    const expected = { kind: 'login', username: input.username, password: input.password }
    expect(await ask({}, turn, false)).toMatchObject(expected)
    expect(await ask()).toMatchObject(expected)
    const authorized = await ask()
    expect(authorized).toMatchObject(expected)
    expect(prompts).toBe(2)
    expect(await passwords.manage({ action: 'settings' })).toMatchObject({ authorized: [account!.id] })
    await passwords.manage({ action: 'revoke', id: account!.id })
    expect(typeof authorized === 'object' && authorized?.isCurrent?.()).toBe(false)
    expect(await ask()).toMatchObject(expected)
    expect(prompts).toBe(3)
    expect(await ask({}, {})).toMatchObject(expected)
    expect(prompts).toBe(4)
    for (const change of [{ sessionId: randomUUID() }, { origin: `${origin}:8443` }, { submit: true }, { privateMode: true }, { mode: 'otp' }, { mode: 'password' }] as const) {
      await ask()
      const before = prompts
      await ask(change)
      expect(prompts).toBe(before + 1)
    }
    const saved = await ask()
    await passwords.manage({ ...input, id: account!.id, username: 'updated-account' })
    expect(typeof saved === 'object' && saved?.isCurrent?.()).toBe(false)
    expect(await passwords.manage({ action: 'settings' })).not.toHaveProperty('authorized')
    grant.revoke()
    host.dispose()
  })

  it('stops a saved account across independent tabs without removing it or stopping other accounts', async () => {
    const changed = vi.fn()
    const { passwords, host } = await setup(true, changed)
    await passwords.manage(input)
    await passwords.manage({ ...input, username: 'another' })
    const [first, second] = await passwords.privateAccounts(origin)
    async function allow(account: NonNullable<typeof first>, submit: boolean) {
      const grant = new BrowserPasswordGrant()
      const interaction = {
        kind: 'password',
        mode: 'login',
        origin,
        privateMode: false,
        allowReuse: true,
        submit,
        sessionId: randomUUID(),
        requestId: randomUUID(),
      } as const
      const answer = await grant.resolve(interaction, passwords, {}, account)
      if (typeof answer !== 'object' || !answer?.isCurrent)
        throw new Error('Missing account authorization')
      return { grant, active: answer.isCurrent }
    }
    const a = await allow(first!, false)
    const b = await allow(first!, true)
    const c = await allow(second!, false)
    expect(await passwords.execute(host, { action: 'settings' })).toMatchObject({ authorized: [first!.id, second!.id] })
    expect([a.active(), b.active(), c.active()]).toEqual([true, true, true])
    expect(changed.mock.calls).toEqual([[], []])
    await passwords.execute(host, { action: 'revoke', id: first!.id })
    expect([a.active(), b.active(), c.active()]).toEqual([false, false, true])
    expect(await passwords.manage({ action: 'settings' })).toMatchObject({ authorized: [second!.id] })
    expect(await passwords.privateAccounts(origin)).toEqual([first, second])
    expect(changed.mock.calls).toEqual([[], [], []])
    c.grant.revoke()
    expect(await passwords.manage({ action: 'settings' })).not.toHaveProperty('authorized')
    host.dispose()
  })

  it('keeps legacy partition credentials isolated when saving a default account', async () => {
    const { host, vault, passwords } = await setup()
    await passwords.manage(input)
    const data = await vault.read('browser', 'accounts') as { accounts: SavedAccount[] }
    const id = data.accounts[0]!.id
    const other = { ...data.accounts[0], profileId: randomUUID() }
    await vault.write('browser', 'accounts', { ...data, accounts: [other], never: [{ origin }] })
    expect(await passwords.manage({ action: 'list' })).toEqual([])
    expect(await passwords.manage({ action: 'reveal', id })).toEqual({ result: 'expired' })
    expect(await passwords.respond({ origin }, { ...request, choice: 'use', id }, () => true)).toBe('expired')
    expect(await passwords.manage(input)).toBe('ok')
    expect(await vault.read('browser', 'accounts')).toMatchObject({ accounts: [other, { username: input.username }] })
    host.dispose()
  })

  it('does not save rejected or stale requests or save when disabled', async () => {
    const { host, vault } = await setup()
    const manager = new BrowserPasswords(vault)
    const save = { ...request, choice: 'save', username: input.username, password: input.password } as const
    expect(await manager.respond({ origin }, save, () => false)).toBe('expired')
    expect(await manager.manage({ action: 'list' })).toEqual([])
    expect(await manager.respond({ origin }, save, () => true)).toBe('ok')
    expect(await manager.manage({ action: 'enable', enabled: false })).toBe('ok')
    expect(await manager.respond({ origin }, { ...save, username: 'other' }, () => true)).toBe('expired')
    host.dispose()
  })
})
