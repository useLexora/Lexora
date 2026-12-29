import type { prepareReleasedLinuxRuntime } from '../../../../platform/linuxWorkspace/workspaceRuntime'
import type { SshLogin } from '../../../../platform/ssh/sshPassword'
import type { SshHostUpdate, SshImportProgress } from '../../../../shared/spaces/linuxWorkspace'
import { randomBytes, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { createTemporaryDirectory } from '@buddy-tests/temporaryDirectories'
import { expect, it, vi } from 'vitest'
import { RuntimeRemoteError, RuntimeRequestTimeoutError } from '../../../../platform/ipc/runtimeRpcPeer'
import { manualCredentialId, SshHostStore } from '../../../../platform/ssh/sshHosts'
import { sshFingerprint } from '../../../../platform/ssh/sshPassword'
import { sshImportJob } from '../sshImportJob'
import { SshPasswords } from '../SshPasswords'

const key = { type: 'ssh-ed25519', data: randomBytes(51).toString('base64') } as const
const input = { hostname: 'test.invalid', name: 'fixture', port: 22, user: 'fixture', remember: false }
const password = randomUUID()

vi.mock('../../../../platform/ssh/sshPassword', async importOriginal => ({
  ...await importOriginal<typeof import('../../../../platform/ssh/sshPassword')>(),
  scanHostKey: async () => key,
}))
vi.mock('../../../../platform/ssh/sshTransport', () => ({
  async probeSshWorkspace(alias: string, signal: AbortSignal, login: SshLogin) {
    signal.throwIfAborted()
    expect(await login.read()).toBe(password)
    expect(login.key).toEqual(key)
    return { alias, user: input.user, uid: 1000, home: '/home/fixture', identity: 'a'.repeat(64) }
  },
}))
vi.mock('../../../../platform/linuxWorkspace/workspaceRuntime', () => ({
  async prepareReleasedLinuxRuntime(options: Parameters<typeof prepareReleasedLinuxRuntime>[0]) {
    await options.confirmInstall?.('linux-x64', 1000, options.version)
    return { release: { target: 'linux-x64' } }
  },
  inspectLinuxDirectory: async () => ({ path: '/home/fixture', directories: [] }),
}))

async function fixture(cancelAt?: 'trust' | 'confirm') {
  const home = join(await createTemporaryDirectory('ssh-import-job-'), 'buddy')
  const unexpected = async () => {
    throw new Error('Unexpected persistent storage access')
  }
  const passwords = new SshPasswords(home, 'fixture-helper', { read: unexpected, write: unexpected, delete: unexpected })
  const hosts = new SshHostStore(home, home, passwords)
  const stages: SshImportProgress[] = []
  const job = sshImportJob(randomUUID(), new AbortController().signal, (state) => {
    stages.push(state)
    if (state.stage === cancelAt)
      job.decide('cancel')
    else if (state.stage === 'trust')
      job.decide({ action: 'trust', password })
    else if (state.stage === 'confirm')
      job.decide('install')
  })
  let pending: Extract<SshHostUpdate, { action: 'manual' }> | undefined
  function change() {
    if (!pending)
      throw new Error('No pending import')
    return pending
  }
  function id() {
    const { workspace, host, key } = change()
    return manualCredentialId(workspace, host, key)
  }
  const commit = () => hosts.update(change())
  const run = (publish: () => Promise<unknown> = commit, source: unknown = input) => job.run(
    source,
    hosts,
    passwords,
    (workspace, signal) => ({ workspace, signal, bootstrap: 'exit 0', directory: home, version: '1.0.0' }),
    async (value) => {
      if (value.action !== 'manual')
        throw new Error('Unexpected import type')
      pending = value
      return publish()
    },
  )
  return { hosts, passwords, stages, run, id, commit, change }
}

it.each(['trust', 'confirm'] as const)('cancels at %s before any persistent host change', async (stage) => {
  const f = await fixture(stage)
  expect(await f.run(undefined, { ...input, password })).toEqual({ status: 'failed', reason: 'invalidInput' })
  await expect(f.run()).rejects.toMatchObject({ name: 'AbortError' })
  expect(f.stages[0]).toEqual({ stage: 'trust', type: key.type, fingerprint: sshFingerprint(key) })
  expect(f.stages.at(-1)?.stage).toBe(stage)
  expect(JSON.stringify(f.stages)).not.toContain(password)
  expect(await f.hosts.list()).toEqual([])
})

it('does not publish the host or fall back to a session when saving was requested but failed', async () => {
  const f = await fixture()
  expect(await f.run(undefined, { ...input, remember: true })).toEqual({ status: 'failed', reason: 'unavailable' })
  expect(await f.hosts.list()).toEqual([])
  expect(JSON.stringify(f.stages)).not.toContain(password)
})

it('keeps the original host format independent of saved credentials', async () => {
  const f = await fixture()
  const saved = new Set<string>()
  vi.spyOn(f.passwords, 'save').mockImplementation(async (id, value, remember) => {
    if (remember && value === password)
      saved.add(id)
  })
  vi.spyOn(f.passwords, 'has').mockImplementation(async id => saved.has(id))
  expect(await f.run(undefined, { ...input, remember: true })).toEqual({ status: 'added', alias: f.change().workspace.alias })
  const [host] = await f.hosts.list()
  expect(host?.passwordSaved).toBe(true)
  expect(JSON.stringify(f.change())).not.toContain(password)
  expect(await f.hosts.stored(f.change().workspace.alias)).toEqual({
    alias: f.change().workspace.alias,
    binding: expect.stringMatching(/^[a-f0-9]{64}$/),
    enabled: true,
    target: 'linux-x64',
    host: f.change().host,
    key,
  })
})

it('releases the staged credential on definitive rejection', async () => {
  const f = await fixture()
  const result = await f.run(async () => {
    throw new RuntimeRemoteError({ code: 1, message: 'write refused' })
  })
  expect(result).toEqual({ status: 'failed', reason: 'saveFailed' })
  expect(await f.passwords.available(f.id())).toBe(false)
  expect(await f.hosts.list()).toEqual([])
})

it.each([true, false])('recovers a lost reply with committed=%s without deleting a usable credential', async (committed) => {
  const f = await fixture()
  const result = await f.run(async () => {
    if (committed)
      await f.commit()
    throw new RuntimeRequestTimeoutError('desktopSsh.updateHost')
  })
  const alias = f.change().workspace.alias
  expect(result).toEqual(committed ? { status: 'added', alias } : { status: 'failed', reason: 'unconfirmed' })
  if (!committed)
    await f.commit()
  expect(JSON.stringify([f.change(), f.stages, await f.hosts.list()])).not.toContain(password)
  expect(await (await f.hosts.login(alias))?.read()).toBe(password)
})
