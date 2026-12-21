import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { afterEach, expect, it } from 'vitest'
import { openSshAliasSchema } from '../../../shared/spaces/linuxWorkspace'
import { manualSshSchema, sshAddress, sshPasswordSchema } from '../../../shared/spaces/sshPassword'
import { manualCredentialId, SshHostStore } from '../sshHosts'
import { sshCommand } from '../sshTransport'

const homes: string[] = []
const workspace = { alias: `manual:${randomUUID()}`, identity: 'a'.repeat(64), uid: 1001, user: 'fixture', home: '/home/fixture' }
const host = { name: '构建工作区', hostname: 'example.invalid', port: 2200, user: workspace.user }
const key = { type: 'ssh-ed25519', data: randomBytes(51).toString('base64') } as const
const record = { action: 'manual', workspace, target: 'linux-x64', host, key } as const

afterEach(async () => {
  await Promise.all(homes.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), 'lexora-ssh-password-'))
  homes.push(home)
  const store = new SshHostStore(home, home)
  await store.update(record)
  return { home, store }
}

it('separates addresses from command arguments, imported aliases and single-line secrets', () => {
  expect(openSshAliasSchema.safeParse(workspace.alias).success).toBe(false)
  for (const hostname of ['-oProxyCommand=test', 'user@host', 'alpha\nbeta', '0.0.0.999', 'ftp://example.invalid', 'example.com:22'])
    expect(manualSshSchema.safeParse({ ...host, hostname }).success).toBe(false)
  expect(sshAddress(manualSshSchema.parse({ ...host, hostname: '[::1]' }))).toBe('fixture@[::1]:2200')
  for (const secret of ['', '\n', 'word\r', 'word\0', '字'.repeat(342)])
    expect(sshPasswordSchema.safeParse(secret).success).toBe(false)
  expect(sshPasswordSchema.parse(' secret ')).toBe(' secret ')
})

it('binds passwords to the pinned key and user, but allows changing the display name without retargeting workspaces', async () => {
  const { home, store } = await fixture()
  const id = manualCredentialId(workspace, host, key)
  for (const changed of [{ hostname: 'other.invalid' }, { port: 22 }, { user: 'other' }])
    expect(manualCredentialId(workspace, { ...host, ...changed }, key)).not.toBe(id)
  expect(manualCredentialId(workspace, host, { ...key, data: randomBytes(51).toString('base64') })).not.toBe(id)
  await store.update({ alias: workspace.alias, action: 'rename', name: 'new name' })
  const reopened = new SshHostStore(home, home, { helper: process.execPath, available: async value => value === id, read: async () => 'test-only' })
  expect(await reopened.list()).toMatchObject([{ name: 'new name', alias: workspace.alias, target: 'linux-x64', available: true, address: 'fixture@example.invalid:2200' }])
  await reopened.authorize(workspace)
  await expect(reopened.authorize({ ...workspace, home: '/tmp' })).rejects.toThrow('SSH_IDENTITY_CHANGED')
  await expect(reopened.update({ ...record, workspace: { ...workspace, alias: `manual:${randomUUID()}` } })).rejects.toThrow('SSH_DUPLICATE_HOST')
  await store.update({ alias: workspace.alias, action: 'disable' })
  await expect(reopened.authorize(workspace)).rejects.toThrow('SSH_HOST_DISABLED')
  await store.update({ alias: workspace.alias, action: 'remove' })
  expect(await reopened.list()).toEqual([])
})

it('only provisions a pinned password transport for an authorized workspace and never serializes the password', async () => {
  const { home } = await fixture()
  const secret = randomBytes(32).toString('base64')
  let reads = 0
  let available = false
  const store = new SshHostStore(home, home, {
    helper: process.execPath,
    available: async () => available,
    read: async () => {
      reads++
      return secret
    },
  })
  const target = { ...workspace }
  await expect(store.authorize(target)).rejects.toThrow('SSH_PASSWORD_REQUIRED')
  expect(() => sshCommand(target, 'exit 0', [])).toThrow()
  available = true
  await store.authorize(target)
  const call = sshCommand(target, 'exit 0', [])
  try {
    expect(call.args).toEqual(expect.arrayContaining(['-F', 'none', '-oStrictHostKeyChecking=yes', '-oControlPath=none', '-oGlobalKnownHostsFile=none', '-oPreferredAuthentications=password', '-oNumberOfPasswordPrompts=1']))
    const knownHosts = await readFile(call.askpass!.knownHosts, 'utf8')
    expect(knownHosts).toBe(`lexora-pinned ${key.type} ${key.data}\n`)
    const saved = await readFile(join(home, 'ssh-imports.json'), 'utf8')
    expect(JSON.stringify([call.args, call.env, saved, knownHosts, target, await store.list()])).not.toContain(secret)
    expect(reads).toBe(0)
    expect(() => sshCommand({ ...target }, 'exit 0', [])).toThrow()
  }
  finally {
    call.askpass?.close()
  }
})

it('rejects a pending credential delivery if a different process disables the host during the vault read', async () => {
  const { home, store } = await fixture()
  const gate = Promise.withResolvers<string>()
  const reading = Promise.withResolvers<void>()
  const runtime = new SshHostStore(home, home, {
    helper: process.execPath,
    available: async () => true,
    read: async () => {
      reading.resolve()
      return gate.promise
    },
  })
  const login = await runtime.login(workspace.alias)
  const secret = login!.read()
  await reading.promise
  await store.update({ alias: workspace.alias, action: 'disable' })
  gate.resolve('fixture')
  await expect(secret).rejects.toThrow('SSH_HOST_DISABLED')
})
