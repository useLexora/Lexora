import { Buffer } from 'node:buffer'
import { randomBytes, randomUUID } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createTemporaryDirectory } from '@buddy-tests/temporaryDirectories'
import { expect, it } from 'vitest'
import { BrowserPasswords } from '../../browser/BrowserPasswords'
import { createCredentialVault } from '../../secrets/CredentialVault'
import { SshPasswords } from '../SshPasswords'

const passphrase = 'test-only-passphrase'
const protection = { create: false, passphrase }
const id = randomBytes(32).toString('hex')

async function fixture(available = true) {
  const home = join(await createTemporaryDirectory('lexora-ssh-passwords-'), 'buddy')
  const values = new Map<string, string>()
  const vault = createCredentialVault({
    buddyHome: home,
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
  const browser = new BrowserPasswords(vault)
  const passwords = new SshPasswords(home, 'helper', vault, browser)
  return { home, browser, passwords, vault }
}

it('shares password-manager verification and lockout without exposing SSH credentials as browser accounts', async () => {
  const { passwords, browser, vault, home } = await fixture()
  expect(await passwords.configured()).toBe(false)
  expect(await passwords.authorize(protection, false)).toBe('invalid')
  expect(await passwords.authorize({ ...protection, create: true }, true)).toBeUndefined()
  expect(await passwords.configured()).toBe(true)
  const secret = randomUUID()
  await passwords.save(id, secret, true)
  const root = join(home, 'secrets', 'ssh')
  const [file] = await readdir(root)
  expect(await readFile(join(root, file!), 'utf8')).not.toContain(secret)
  expect(await browser.manage({ action: 'list' })).toEqual([])
  const reopened = new SshPasswords(home, 'helper', vault, browser)
  expect(await reopened.available(id)).toBe(true)
  expect(await reopened.read(id)).toBe(secret)
  expect(await browser.manage({ action: 'rotate', passphrase, next: 'new-fixture-passphrase' })).toBe('ok')
  for (let attempt = 0; attempt < 4; attempt++)
    expect(await reopened.authorize(protection, false)).toBe('invalid')
  expect(await browser.manage({ action: 'rotate', passphrase, next: 'other-passphrase' })).toBe('locked')
  expect(await reopened.authorize({ create: false, passphrase: 'new-fixture-passphrase' }, false)).toBe('locked')
})

it('keeps a session-only password usable without a secure backend and never falls back to plain text', async () => {
  const { passwords, vault, home } = await fixture(false)
  expect(await passwords.authorize({ ...protection, create: true }, true)).toBe('unavailable')
  await expect(passwords.save(id, 'secret', true)).rejects.toThrow()
  await passwords.save(id, 'secret', false)
  expect(await passwords.read(id)).toBe('secret')
  expect(await passwords.has(id)).toBe(false)
  expect(await new SshPasswords(home, 'helper', vault).available(id)).toBe(false)
  passwords.forget(id)
  expect(await passwords.available(id)).toBe(false)
})

it('distinguishes inaccessible saved credentials from a missing session password', async () => {
  const { home, passwords, vault } = await fixture()
  await passwords.save(id, 'fixture-secret', true)
  const blocked = new SshPasswords(home, 'helper', {
    ...vault,
    safeStorageAvailable: () => false,
    async read() {
      throw new Error('private details')
    },
  })
  await expect(blocked.available(id)).rejects.toThrow('SSH_VAULT_UNAVAILABLE')
  await expect(blocked.read(id)).rejects.toThrow('SSH_VAULT_UNAVAILABLE')
  expect(await blocked.available(randomUUID())).toBe(false)
  expect(await blocked.has(id)).toBe(true)
})

it('blocks new and in-flight reads during credential replacement without interrupting other hosts', async () => {
  const { home, vault } = await fixture()
  const first = Promise.withResolvers<string>()
  const other = Promise.withResolvers<string>()
  const passwords = new SshPasswords(home, 'helper', { ...vault, read: async (_, key) => key === id ? first.promise : other.promise })
  const before = passwords.read(id)
  const unrelated = passwords.read(randomUUID())
  await passwords.suspend(id, async () => {
    await expect(passwords.read(id)).rejects.toThrow('SSH_HOST_DISABLED')
    await expect(passwords.available(id)).rejects.toThrow('SSH_HOST_DISABLED')
    await passwords.save(id, 'replacement', true)
  })
  first.resolve('stale')
  other.resolve('valid')
  await expect(before).rejects.toThrow('SSH_PASSWORD_REQUIRED')
  await expect(unrelated).resolves.toBe('valid')
  expect(await passwords.has(id)).toBe(true)
  await passwords.remove(id)
  expect(await passwords.available(id)).toBe(false)
})
