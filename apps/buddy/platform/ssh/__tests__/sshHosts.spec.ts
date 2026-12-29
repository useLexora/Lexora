import { randomUUID } from 'node:crypto'
import { cp, mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { SpaceDirectorySelectionLedger } from '../../../electron/main/spaceDirectorySelections'
import { SshHostStore } from '../sshHosts'

const homes: string[] = []
afterEach(async () => {
  await Promise.all(homes.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

function target(alias: string) {
  return { alias, identity: 'a'.repeat(64), uid: 1000, home: '/home/user', user: 'user' }
}

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), 'lexora-ssh-hosts-'))
  homes.push(home)
  const config = join(home, '.ssh', 'config')
  const included = join(home, '.ssh', 'hosts with spaces', 'dev.conf')
  await mkdir(join(home, '.ssh', 'hosts with spaces'), { recursive: true })
  await writeFile(config, 'Include "hosts with spaces/*.conf"\nHOST=dev second *.corp !except # ignored\nHost *\n User test\n')
  await writeFile(included, 'Include ~/\.ssh/config\nHost dev lab ?wild -oOption=bad user@host\n  HostName example.invalid\n')
  return { home, config, included, store: new SshHostStore(join(home, 'profile'), home) }
}

it('keeps the journal owner stable per local profile and SSH binding, not in a copied profile', async () => {
  const { home, store } = await fixture()
  const profile = randomUUID()
  const dev = target('dev')
  await store.update({ action: 'import', workspace: dev })
  const reopened = new SshHostStore(join(home, 'profile'), home)
  const [owner, concurrent] = await Promise.all([store.fileOwner(profile, dev), reopened.fileOwner(profile, dev)])
  expect(concurrent).toBe(owner)
  expect(await reopened.fileOwner(profile, { ...dev })).toBe(owner)
  expect(await store.fileOwner(profile, target('lab'))).not.toBe(owner)
  expect(await store.fileOwner(randomUUID(), dev)).not.toBe(owner)
  const other = await fixture()
  await cp(join(home, 'profile'), join(other.home, 'profile'), { recursive: true })
  await other.store.authorize(dev)
  expect(await other.store.fileOwner(profile, dev)).not.toBe(owner)
  expect(await new SshHostStore(join(home, 'relocated'), home).fileOwner(profile, dev)).toBe(owner)
})

it('discovers concrete aliases across includes without following cycles, expanding patterns or executing directives', async () => {
  const { home, config, included, store } = await fixture()
  const snapshot = await Promise.all([config, included].map(file => readFile(file, 'utf8')))
  expect(await store.list()).toEqual([])
  const configModifiedAt = expect.any(Number)
  const binding = expect.stringMatching(/^[a-f0-9]{64}$/)
  expect(await store.candidates()).toEqual([
    { alias: 'dev', address: 'example.invalid', configModifiedAt },
    { alias: 'lab', address: 'example.invalid', configModifiedAt },
    { alias: 'second', configModifiedAt },
  ])
  await expect(store.update({ action: 'import', workspace: target('unknown') })).rejects.toThrow('SSH_HOST_DISABLED')
  await expect(store.update({ action: 'import', workspace: target('-oProxyCommand=invalid') })).rejects.toThrow()
  await Promise.all([store.update({ action: 'import', workspace: target('dev') }), store.update({ action: 'import', workspace: target('lab') })])
  expect(await store.list()).toEqual([
    { alias: 'dev', enabled: true, available: true, address: 'example.invalid', binding, configModifiedAt },
    { alias: 'lab', enabled: true, available: true, address: 'example.invalid', binding, configModifiedAt },
  ])
  expect(await Promise.all([config, included].map(file => readFile(file, 'utf8')))).toEqual(snapshot)
  expect(await readdir(join(home, 'profile'))).toEqual(['ssh-imports.json'])
  expect(JSON.parse(await readFile(join(home, 'profile', 'ssh-imports.json'), 'utf8'))).toEqual([
    { alias: 'dev', enabled: true, binding: expect.stringMatching(/^[a-f0-9]{64}$/) },
    { alias: 'lab', enabled: true, binding: expect.stringMatching(/^[a-f0-9]{64}$/) },
  ])
  expect(await store.candidates()).toEqual([{ alias: 'second', configModifiedAt }])
})

it('requires a completed import before toggling and keeps disabled imports out of candidates after restart', async () => {
  const { home, config, store } = await fixture()
  await writeFile(config, 'Host dev\n  User alice\n  Hostname example.invalid\n  Port 2200\nHost lab\n  HostName %h.local\nMatch all\n  User other\n')
  await expect(store.update({ alias: 'dev', action: 'enable' })).rejects.toThrow('SSH_HOST_DISABLED')
  await expect(store.update({ alias: 'dev', action: 'disable' })).rejects.toThrow('SSH_HOST_DISABLED')
  expect(await store.list()).toEqual([])
  await store.update({ action: 'import', workspace: target('dev') })
  await store.update({ alias: 'dev', action: 'disable' })
  await expect(store.update({ action: 'import', workspace: target('dev') })).rejects.toThrow('SSH_HOST_DISABLED')
  const reopened = new SshHostStore(join(home, 'profile'), home)
  expect(await reopened.list()).toEqual([{ alias: 'dev', address: 'alice@example.invalid:2200', enabled: false, available: true, binding: expect.any(String), configModifiedAt: expect.any(Number) }])
  expect(await reopened.candidates()).toEqual([{ alias: 'lab', configModifiedAt: expect.any(Number) }])
  await expect(reopened.authorize(target('dev'))).rejects.toThrow('SSH_HOST_DISABLED')
  await reopened.update({ alias: 'dev', action: 'enable' })
  await store.authorize(target('dev'))
})

it('denies disabled or missing aliases in an already open service and preserves user choices across config loss', async () => {
  const { home, config, store } = await fixture()
  const runtime = new SshHostStore(join(home, 'profile'), home)
  await expect(runtime.authorize(target('dev'))).rejects.toThrow('SSH_HOST_DISABLED')
  await store.update({ action: 'import', workspace: target('dev') })
  await runtime.authorize(target('dev'))
  await rm(config)
  expect(await store.list()).toEqual([{ alias: 'dev', enabled: true, available: false, binding: expect.any(String), configModifiedAt: 0 }])
  await expect(runtime.authorize(target('dev'))).rejects.toThrow('SSH_HOST_DISABLED')
  await store.update({ alias: 'dev', action: 'disable' })
  await writeFile(config, 'Host dev\n')
  await expect(runtime.authorize(target('dev'))).rejects.toThrow('SSH_HOST_DISABLED')
})

it('keeps the verified host and user across toggles and requires reimport to change them', async () => {
  const { config, store } = await fixture()
  const workspace = target('dev')
  const replacement = { ...workspace, identity: 'b'.repeat(64) }
  await store.update({ action: 'import', workspace })
  await store.update({ alias: 'dev', action: 'disable' })
  await store.authorize(workspace, false)
  await expect(store.authorize(replacement, false)).rejects.toThrow('SSH_IDENTITY_CHANGED')
  await store.update({ alias: 'dev', action: 'enable' })
  for (const change of [replacement, { uid: 1001 }, { user: 'other' }, { home: '/different' }])
    await expect(store.authorize({ ...workspace, ...change })).rejects.toThrow('SSH_IDENTITY_CHANGED')
  await expect(store.update({ action: 'import', workspace: replacement })).rejects.toThrow('SSH_HOST_DISABLED')
  await store.authorize(workspace)
  const [original] = await store.list()
  await store.login(original!)
  await rm(config)
  await store.update({ alias: 'dev', action: 'remove' })
  expect(await store.list()).toEqual([])
  await writeFile(config, 'Host dev\n')
  await expect(store.authorize(workspace, false)).rejects.toThrow('SSH_HOST_DISABLED')
  await store.update({ action: 'import', workspace: replacement })
  await store.authorize(replacement)
  await expect(store.login(original!)).rejects.toThrow('SSH_IDENTITY_CHANGED')
  await expect(store.authorize(replacement, true, original!.binding)).rejects.toThrow('SSH_IDENTITY_CHANGED')
  await expect(store.authorize(workspace)).rejects.toThrow('SSH_IDENTITY_CHANGED')
})

it('reflects changes in global defaults and included files even when the alias stays the same', async () => {
  const { config, included, store } = await fixture()
  const defaults = (port: number) => `Include "hosts with spaces/*.conf"\nHost *\n  Port ${port}\n`
  await writeFile(config, defaults(2200))
  await utimes(included, 100, 100)
  await utimes(config, 200, 200)
  const [candidate] = await store.candidates()
  await store.update({ action: 'import', workspace: target('dev') })
  const [original] = await store.list()
  expect(original).toMatchObject({ ...candidate, binding: expect.stringMatching(/^[a-f0-9]{64}$/), configModifiedAt: 200_000 })
  await writeFile(config, defaults(2201))
  await utimes(config, 300, 300)
  expect(await store.list()).toEqual([{ ...original, configModifiedAt: 300_000 }])
  await writeFile(included, 'Host dev\n  HostName other.invalid\n')
  await utimes(included, 400, 400)
  expect(await store.list()).toEqual([{ ...original, address: 'other.invalid', configModifiedAt: 400_000 }])
})

it('binds a directory selection to the transport, endpoint, user and home rather than just the path', () => {
  const ledger = new SpaceDirectorySelectionLedger()
  const workspace = target('dev')
  ledger.issue('/work', workspace)
  expect(ledger.consume('/work')).toBe(false)
  for (const change of [{ alias: 'lab' }, { identity: 'b'.repeat(64) }, { uid: 1001 }, { user: 'other' }, { home: '/different' }])
    expect(ledger.consume('/work', { ...workspace, ...change })).toBe(false)
  expect(ledger.consume('/work', workspace)).toBe(true)
  expect(ledger.consume('/work', workspace)).toBe(false)
  const other = { ...workspace, alias: 'lab' }
  ledger.issue('/work', workspace)
  ledger.issue('/work', other)
  ledger.revokeSsh(workspace.alias)
  expect(ledger.consume('/work', workspace)).toBe(false)
  expect(ledger.consume('/work', other)).toBe(true)
})
