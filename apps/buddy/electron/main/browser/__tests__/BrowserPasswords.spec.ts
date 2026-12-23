import type { SavedAccount } from '../../../../shared/browser/browserPasswords'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { createTemporaryDirectory } from '@buddy-tests/temporaryDirectories'
import { describe, expect, it } from 'vitest'
import { passwordCommandSchema } from '../../../../shared/browser/browserPasswords'
import { createCredentialVault } from '../../secrets/CredentialVault'
import { BrowserPasswordPrompt } from '../BrowserPasswordPrompt'
import { BrowserPasswords } from '../BrowserPasswords'
import { createFixture } from './browserHostFixture'

const origin = 'https://example.test'
const input = { action: 'save', origin, username: 'tester', password: 'test-only-value', passphrase: 'test-only-passphrase' } as const
const request = { sessionId: randomUUID(), requestId: randomUUID() }

async function setup(available = true) {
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
  return { passwords: new BrowserPasswords(vault), host, vault, root }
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

  it('serializes changes, scopes accounts and requires authentication for every disclosure and mutation', async () => {
    const { host, passwords, vault } = await setup()
    expect(await Promise.all([passwords.execute(host, input), passwords.execute(host, { ...input, username: 'other' })])).toEqual(['ok', 'ok'])
    const manager = new BrowserPasswords(vault)
    const list = await manager.manage({ action: 'list', origin }) as SavedAccount[]
    expect(list).toHaveLength(2)
    const id = list[0]!.id
    expect(list[0]).toEqual({ origin, username: 'tester', id })
    expect(await manager.manage({ action: 'list', origin: 'https://other.test' })).toEqual([])
    const wrong = 'wrong-passphrase'
    expect(await manager.manage({ action: 'reveal', id, passphrase: wrong })).toEqual({ result: 'invalid' })
    expect(await manager.manage({ ...input, id, username: 'edited', passphrase: wrong })).toBe('invalid')
    expect(await manager.manage({ action: 'remove', id, passphrase: wrong })).toBe('invalid')
    expect(await manager.manage({ ...input, id, password: 'updated' })).toBe('ok')
    expect(await manager.manage({ action: 'reveal', id, passphrase: input.passphrase })).toEqual({ result: 'ok', password: 'updated' })
    const fills: string[] = []
    const accept = (password: string) => !!fills.push(password)
    const use = { ...request, choice: 'use', id } as const
    expect(await manager.respond({ origin: `${origin}.other` }, use, accept)).toBe('expired')
    expect(await manager.respond({ origin }, use, accept)).toBe('ok')
    expect(fills).toEqual(['updated'])
    expect(await manager.manage({ action: 'remove', id, passphrase: input.passphrase })).toBe('ok')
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
      await passwords.manage({ action: 'remove', id: account!.id, passphrase: input.passphrase })
      return { kind: 'account', id: account!.id }
    })
    expect(await deleted.wait(() => {}, passwords)).toBeNull()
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
    expect(await passwords.manage({ action: 'reveal', id, passphrase: input.passphrase })).toEqual({ result: 'expired' })
    expect(await passwords.respond({ origin }, { ...request, choice: 'use', id }, () => true)).toBe('expired')
    expect(await passwords.manage(input)).toBe('ok')
    expect(await vault.read('browser', 'accounts')).toMatchObject({ accounts: [other, { username: input.username }] })
    host.dispose()
  })

  it('does not save rejected or stale requests or save when disabled', async () => {
    const { host, vault } = await setup()
    const manager = new BrowserPasswords(vault)
    const save = { ...request, choice: 'save', username: input.username, password: input.password, passphrase: input.passphrase } as const
    expect(await manager.respond({ origin }, save, () => false)).toBe('expired')
    expect(await manager.manage({ action: 'list' })).toEqual([])
    expect(await manager.respond({ origin }, save, () => true)).toBe('ok')
    expect(await manager.manage({ action: 'enable', enabled: false })).toBe('ok')
    expect(await manager.respond({ origin }, { ...save, username: 'other' }, () => true)).toBe('expired')
    host.dispose()
  })
})
