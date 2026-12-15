import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { ipcMain } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import { spawnLinuxTerminal } from '../../../../platform/linuxWorkspace/workspaceRuntime'
import { launchTerminal, terminalLaunchFailure } from '../launchTerminal'
import { registerTerminalIpc } from '../registerTerminalIpc'

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn(), removeHandler: vi.fn() } }))
vi.mock('../../ipc', () => ({ assertTrustedSender: () => {} }))

vi.mock('../../../../platform/linuxWorkspace/workspaceRuntime', () => ({ spawnLinuxTerminal: vi.fn() }))

const user = { uid: 1000, user: 'tester', home: '/home/tester' }
const ssh = { ...user, alias: 'build', identity: '1'.repeat(64) }
const wsl = { ...user, distributionId: '4370b05d-e61f-41be-ba80-6f7ca2421e04', distributionName: 'Test' }
const release = { target: 'linux-x64', version: '1.0.0', sha256: 'b'.repeat(64) } as const
const cwd = '/home/tester/project'

function noLocalHelper(): never {
  throw new Error('Unexpected local terminal')
}

describe('remote Linux terminal launch diagnostics', () => {
  it('does not expose SSH stderr or translate bootstrap errors into WSL prompts', () => {
    for (const target of [{ kind: 'ssh', workspace: ssh }, { kind: 'wsl', workspace: wsl }] as const) {
      const stderr = new PassThrough()
      vi.mocked(spawnLinuxTerminal).mockReturnValueOnce({ stderr } as unknown as ChildProcessWithoutNullStreams)
      const terminal = launchTerminal({ ...target, cwd, release }, noLocalHelper)
      stderr.end('private diagnostic\nWSL_WORKSPACE_USER_CHANGED\n')
      expect(terminal.failure(new Error('TERMINAL_START_FAILED'))).toBe(target.kind === 'ssh' ? 'sshRuntime' : 'wslIdentity')
    }
  })

  it('reports a synchronous SSH transport failure as a generic launch failure', () => {
    vi.mocked(spawnLinuxTerminal).mockImplementationOnce(() => {
      throw new Error('WSL_RUNTIME_UNAVAILABLE')
    })
    const failure = () => {
      try {
        launchTerminal({ kind: 'ssh', workspace: ssh, cwd, release }, noLocalHelper)
      }
      catch (error) {
        return terminalLaunchFailure(error)
      }
    }
    expect(failure()).toBe('failed')
  })
})

it('reserves terminal slots during SSH authorization and cancels starts on disconnect', async () => {
  const sender = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false })
  const window = { webContents: sender } as unknown as BrowserWindow
  const entered = Promise.withResolvers<void>()
  const authorized = Promise.withResolvers<void>()
  let waiting = 0
  const terminals = registerTerminalIpc({
    getWindow: () => window,
    executable: noLocalHelper,
    resolveLaunch: async () => ({ kind: 'ssh', workspace: ssh, release, cwd }),
    async authorizeSsh() {
      if (++waiting === 16)
        entered.resolve()
      await authorized.promise
    },
  })
  const handler = vi.mocked(ipcMain.handle).mock.calls.at(-1)![1]
  const create = () => handler({ sender } as unknown as IpcMainInvokeEvent, { action: 'create', target: { kind: 'directory' } })
  try {
    const pending = Array.from({ length: 16 }, create)
    await entered.promise
    await expect(create()).resolves.toEqual({ error: 'limit' })
    await terminals.disconnectSsh(ssh.alias)
    authorized.resolve()
    expect(await Promise.all(pending)).toEqual(Array.from({ length: 16 }, () => ({ error: 'sshDisabled' })))
    const beforeResolution = create()
    await terminals.disconnectSsh(ssh.alias)
    await expect(beforeResolution).resolves.toEqual({ error: 'sshDisabled' })
  }
  finally {
    authorized.resolve()
    await terminals.dispose()
  }
})
