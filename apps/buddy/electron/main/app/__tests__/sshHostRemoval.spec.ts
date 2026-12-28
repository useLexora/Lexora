import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import type { SshHostUpdate } from '../../../../shared/spaces/linuxWorkspace'
import type { DesktopRuntimeHost } from '../DesktopRuntimeHost'
import { Buffer } from 'node:buffer'
import { randomBytes, randomUUID } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { createTemporaryDirectory } from '@buddy-tests/temporaryDirectories'
import { ipcMain } from 'electron'
import { afterEach, expect, it, vi } from 'vitest'
import { manualCredentialId, SshHostStore } from '../../../../platform/ssh/sshHosts'
import { DESKTOP_IPC_CHANNELS } from '../../../shared/desktopApi'
import { BrowserPasswords } from '../../browser/BrowserPasswords'
import { createCredentialVault } from '../../secrets/CredentialVault'
import { SpaceDirectorySelectionLedger } from '../../spaceDirectorySelections'
import { registerSshWorkspaceIpc } from '../registerSshWorkspaceIpc'
import { SshPasswords } from '../SshPasswords'

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn(), removeHandler: vi.fn() } }))
const probeSshWorkspace = vi.hoisted(() => vi.fn())
vi.mock('../../../../platform/ssh/sshTransport', () => ({ probeSshWorkspace }))

const alias = `manual:${randomUUID()}`
const workspace = { alias, identity: 'a'.repeat(64), uid: 1001, user: 'fixture', home: '/home/fixture' }
const host = { name: 'fixture', hostname: 'example.invalid', port: 22, user: workspace.user }
const key = { type: 'ssh-ed25519', data: randomBytes(51).toString('base64') } as const
const id = manualCredentialId(workspace, host, key)
const auth = { passphrase: 'fixture-auth', create: false }
let dispose: (() => void) | undefined

afterEach(() => {
  dispose?.()
  vi.clearAllMocks()
})

async function fixture() {
  const home = join(await createTemporaryDirectory('ssh-host-removal-'), 'buddy')
  const values = new Map<string, string>()
  const vault = createCredentialVault({
    buddyHome: home,
    cipher: {
      available: () => true,
      encrypt(value) {
        const id = randomUUID()
        values.set(id, value)
        return Buffer.from(id)
      },
      decrypt: key => values.get(key.toString())!,
    },
  })
  const passwords = new SshPasswords(home, 'helper', vault, new BrowserPasswords(vault))
  await passwords.authorize({ ...auth, create: true }, true)
  await passwords.save(id, 'test-only-secret', true)
  const store = new SshHostStore(home, home, passwords)
  await store.update({ action: 'manual', workspace, target: 'linux-x64', host, key })
  const ledger = new SpaceDirectorySelectionLedger()
  ledger.issue(workspace.home, workspace)
  const fault = { stage: '' }
  const runtime = {
    sshPasswords: passwords,
    service: {
      async request(_: string, change: SshHostUpdate) {
        if (change.action === fault.stage)
          throw new Error('write failure')
        await store.update(change)
        if (`${change.action}-reply` === fault.stage)
          throw new Error('lost reply')
      },
    },
  } as unknown as DesktopRuntimeHost
  const sender = { mainFrame: {} }
  const window = { webContents: sender } as unknown as BrowserWindow
  const event = { sender, senderFrame: sender.mainFrame } as unknown as IpcMainInvokeEvent
  const connections = new Set([alias])
  dispose = registerSshWorkspaceIpc(runtime, home, () => window, ledger, store, async (alias) => {
    connections.delete(alias)
  })
  const handle = vi.mocked(ipcMain.handle).mock.calls.find(([channel]) => channel === DESKTOP_IPC_CHANNELS.sshUpdateHost)![1]
  const testHandle = vi.mocked(ipcMain.handle).mock.calls.find(([channel]) => channel === DESKTOP_IPC_CHANNELS.sshTest)![1]
  const passwordHandle = vi.mocked(ipcMain.handle).mock.calls.find(([channel]) => channel === DESKTOP_IPC_CHANNELS.sshPasswordChange)![1]
  return {
    remove: (passphrase = auth.passphrase) => handle(event, { alias, action: 'remove' }, { ...auth, passphrase }),
    test: (secret?: string) => testHandle(event, alias, secret),
    passwordChange: (input: unknown) => passwordHandle(event, input),
    fault,
    imports: join(home, 'ssh-imports.json'),
    passwords,
    isActive: () => connections.has(alias) || ledger.includes(workspace.home, workspace),
    list: () => store.list(),
  }
}

it('keeps credentials and connections intact when authorization or the initial disable fails', async () => {
  const f = await fixture()
  expect(await f.remove('wrong-passphrase')).toBe('invalid')
  f.fault.stage = 'disable'
  expect(await f.remove()).toBe('saveFailed')
  expect(await f.list()).toMatchObject([{ alias, enabled: true, passwordSaved: true }])
  expect(await f.passwords.read(id)).toBe('test-only-secret')
  expect(f.isActive()).toBe(true)
})

it('revokes a committed disable after a lost reply, then retries removal without discarding credentials prematurely', async () => {
  const f = await fixture()
  f.fault.stage = 'disable-reply'
  expect(await f.remove()).toBe('saveFailed')
  expect(await f.list()).toMatchObject([{ alias, enabled: false, passwordSaved: true }])
  expect(f.isActive()).toBe(false)
  f.fault.stage = 'remove'
  expect(await f.remove()).toBe('saveFailed')
  expect(await f.list()).toMatchObject([{ alias, enabled: false, passwordSaved: false }])
  f.fault.stage = 'remove-reply'
  expect(await f.remove()).toBeNull()
  expect(await f.list()).toEqual([])
})

it('leaves the imported host file untouched when testing, deleting or replacing credentials', async () => {
  const f = await fixture()
  const original = await readFile(f.imports, 'utf8')
  const { ino } = await stat(f.imports)
  probeSshWorkspace.mockResolvedValueOnce(workspace)
  expect(await f.test()).toBeNull()
  probeSshWorkspace.mockRejectedValueOnce(new Error('SSH_AUTHENTICATION_FAILED'))
  expect(await f.test()).toBe('authentication')

  expect(await f.passwordChange({ action: 'delete', alias, protection: auth })).toBeNull()
  expect(await f.list()).toMatchObject([{ alias, passwordSaved: false }])
  probeSshWorkspace.mockResolvedValueOnce(workspace)
  expect(await f.test('session-only-secret')).toBeNull()
  expect(await f.passwords.has(id)).toBe(false)

  probeSshWorkspace.mockResolvedValueOnce(workspace)
  expect(await f.passwordChange({ action: 'save', alias, password: 'updated-secret', protection: auth })).toBeNull()
  expect(await f.passwords.read(id)).toBe('updated-secret')
  expect(await readFile(f.imports, 'utf8')).toBe(original)
  expect((await stat(f.imports)).ino).toBe(ino)
})
