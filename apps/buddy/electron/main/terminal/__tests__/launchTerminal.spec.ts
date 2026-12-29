import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { ipcMain } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import { prepareReleasedLinuxRuntime, spawnLinuxTerminal } from '../../../../platform/linuxWorkspace/workspaceRuntime'
import { probeSshWorkspace } from '../../../../platform/ssh/sshTransport'
import { terminalRequestSchema } from '../../../../shared/terminal/desktopTerminal'
import { AgentTerminal } from '../agentTerminal'
import { launchTerminal, terminalLaunchFailure } from '../launchTerminal'
import { registerTerminalIpc } from '../registerTerminalIpc'
import { resolveTerminalLaunch } from '../resolveTerminalLaunch'

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn(), removeHandler: vi.fn() } }))
vi.mock('../../ipc', () => ({ assertTrustedSender: () => {} }))

vi.mock('../../../../platform/linuxWorkspace/workspaceRuntime', () => ({ spawnLinuxTerminal: vi.fn(), prepareReleasedLinuxRuntime: vi.fn() }))
vi.mock('../../../../platform/ssh/sshTransport', () => ({ probeSshWorkspace: vi.fn() }))

const user = { uid: 1000, user: 'tester', home: '/home/tester' }
const ssh = { ...user, alias: 'build', identity: '1'.repeat(64) }
const target = { kind: 'ssh', alias: ssh.alias, binding: 'a'.repeat(64) } as const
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

describe('launching SSH device terminals', () => {
  function fixture() {
    let binding = target.binding
    const installed: string[] = []
    const device = {
      homeDirectory: () => ssh.home,
      sshHosts: {
        async login() { return undefined },
        async authorize(_workspace: typeof ssh, _enabled?: boolean, expected?: string) {
          if (expected !== binding)
            throw new Error('SSH_IDENTITY_CHANGED')
        },
      },
      version: release.version,
      runtimeDirectory: '/cache',
      signal: new AbortController().signal,
      confirmSshInstall: vi.fn(async () => false),
    }
    vi.mocked(probeSshWorkspace).mockResolvedValue(ssh)
    vi.mocked(prepareReleasedLinuxRuntime).mockImplementation(async (options) => {
      await options.confirmInstall?.(release.target, 1024, release.version)
      installed.push(binding)
      return { ssh, uid: ssh.uid, release }
    })
    const launch = () => resolveTerminalLaunch(target, { request: noLocalHelper, pickDirectory: noLocalHelper, device })
    function replace() {
      binding = 'c'.repeat(64)
    }
    return { launch, installed, confirm: device.confirmSshInstall, replace }
  }

  it('requires a binding and never installs on cancellation or after replacement during the prompt', async () => {
    expect(terminalRequestSchema.safeParse({ action: 'create', target: { kind: 'ssh', alias: ssh.alias } }).success).toBe(false)
    const f = fixture()
    expect(await f.launch()).toBeNull()
    expect(f.confirm).toHaveBeenCalledWith(ssh, release.target, 1024, release.version)
    f.confirm.mockImplementationOnce(async () => {
      f.replace()
      return true
    })
    await expect(f.launch()).rejects.toThrow('SSH_IDENTITY_CHANGED')
    expect(f.installed).toEqual([])
  })

  it('uses the verified home after approval and reuses an installed runtime without prompting', async () => {
    const f = fixture()
    f.confirm.mockResolvedValueOnce(true)
    const expected = { kind: 'ssh', workspace: ssh, cwd: ssh.home, release }
    expect(await f.launch()).toEqual(expected)
    expect(f.installed).toEqual([target.binding])
    vi.mocked(prepareReleasedLinuxRuntime).mockResolvedValueOnce({ ssh, uid: ssh.uid, release })
    expect(await f.launch()).toEqual(expected)
    expect(f.confirm).toHaveBeenCalledOnce()
  })
})

it('cancels a pending device launch on disconnect before the runtime can be installed', async () => {
  const sender = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false })
  const window = { webContents: sender } as unknown as BrowserWindow
  const decision = Promise.withResolvers<void>()
  const terminals = registerTerminalIpc({
    getWindow: () => window,
    executable: noLocalHelper,
    async resolveLaunch(_, __, signal) {
      await decision.promise
      signal.throwIfAborted()
      throw new Error('UNEXPECTED_INSTALL')
    },
    authorizeSsh: noLocalHelper,
  })
  try {
    const handler = vi.mocked(ipcMain.handle).mock.calls.at(-1)![1]
    const launch = handler({ sender } as unknown as IpcMainInvokeEvent, { action: 'create', target })
    await terminals.disconnectSsh(target.alias)
    decision.resolve()
    await expect(launch).resolves.toEqual({ error: 'sshDisabled' })
  }
  finally {
    decision.resolve()
    await terminals.dispose()
  }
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

it('maps device terminal failures accurately and keeps device terminals invisible to agents', () => {
  expect(terminalLaunchFailure(new Error('SSH_PASSWORD_REQUIRED'))).toBe('sshPasswordRequired')
  expect(terminalLaunchFailure(new Error('WORKSPACE_RUNTIME_REPAIR_REQUIRED'))).toBe('wslRuntime')
  expect(terminalLaunchFailure(new Error('WSL_RUNTIME_TIMEOUT'))).toBe('timeout')
  const session = {
    id: '00000000-0000-4000-8000-000000000001' as const,
    seq: 1,
    exitCode: null,
    readScreen: () => ({ seq: 1, screen: 'normal' as const, text: '', input: null, lastCommand: null, reset: false, truncated: false, exitCode: null }),
    snapshot: () => ({ seq: 1, cols: 80, rows: 24, data: '', exitCode: null }),
    async resize() {},
    async write() {},
    async close() {},
  }
  const owner = { conversationId: 'task', buddyId: 'actor', branchId: 'main', runId: 'run', generation: 1, workspaceKey: null, userSessions: true }
  const localTerminal = new AgentTerminal(session, { kind: 'local', cwd: '/home/tester' }, { kind: 'local' })
  const sshTerminal = new AgentTerminal(session, { kind: 'ssh', workspace: ssh, cwd: ssh.home, release }, target)
  const wslTerminal = new AgentTerminal(session, { kind: 'wsl', workspace: wsl, cwd: wsl.home, release }, { kind: 'wsl', distributionId: wsl.distributionId })
  expect(localTerminal.visible(owner)).toBe(false)
  expect(sshTerminal.visible(owner)).toBe(false)
  expect(wslTerminal.visible(owner)).toBe(false)
  expect(sshTerminal.sshAlias).toBe(ssh.alias)
})
