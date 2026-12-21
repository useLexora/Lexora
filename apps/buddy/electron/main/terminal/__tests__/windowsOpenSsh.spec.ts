import { spawn } from 'node:child_process'
import process from 'node:process'
import { afterEach, expect, it, vi } from 'vitest'
import { createChildProcessEnvironment } from '../../../../platform/process/childProcessEnvironment'
import { captureHostShellDirectories, createWindowsHostShellDirectoryHandoff, windowsProgramDataEnvironment } from '../../../../platform/process/windowsHostShellDirectories'
import { openSshEnvironment, sshBinary } from '../../../../platform/ssh/sshPassword'
import { sshCommand } from '../../../../platform/ssh/sshTransport'
import { launchTerminal } from '../launchTerminal'

vi.mock('node:process', () => ({ default: { platform: 'win32', env: {} } }))
vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  spawn: vi.fn(() => ({ stderr: { resume() {} } })),
}))

const parent = {
  SystemRoot: 'C:\\Windows',
  ProgramData: 'E:\\共享 Data',
  WINDIR: 'C:\\Windows',
  PATH: 'Z:\\untrusted',
  UNRELATED_SECRET: 'not-inherited',
}
const workspace = { alias: 'fixture', identity: 'a'.repeat(64), uid: 1000, user: 'tester', home: '/home/tester' }

afterEach(() => {
  process.env = {}
  captureHostShellDirectories()
})

it('gives the local terminal and OpenSSH the desktop ProgramData, not the entire host environment', () => {
  process.env = { ...parent }
  launchTerminal({ kind: 'local', cwd: 'D:\\work' }, () => 'terminal.exe')
  const terminal = vi.mocked(spawn).mock.lastCall?.[2]?.env
  expect(terminal).toMatchObject({ PROGRAMDATA: parent.ProgramData })
  expect(terminal).not.toHaveProperty('UNRELATED_SECRET')
  expect(openSshEnvironment()).toEqual({ SystemRoot: parent.SystemRoot, PROGRAMDATA: parent.ProgramData })
  expect(sshBinary('ssh-keyscan')).toBe('C:\\Windows\\System32\\OpenSSH\\ssh-keyscan.exe')
  expect(createChildProcessEnvironment({ source: parent })).not.toHaveProperty('PROGRAMDATA')
})

it('restores only ProgramData for the daemon desktop and SSH transport without polluting Core', () => {
  process.env = { SystemRoot: parent.SystemRoot, ...createWindowsHostShellDirectoryHandoff(parent, 'win32') }
  captureHostShellDirectories()
  expect(windowsProgramDataEnvironment()).toEqual({ PROGRAMDATA: parent.ProgramData })
  const call = sshCommand(workspace, 'exit 0', [])
  expect(call.binary).toBe('C:\\Windows\\System32\\OpenSSH\\ssh.exe')
  expect(call.env).toMatchObject({ PROGRAMDATA: parent.ProgramData, SSH_ASKPASS_REQUIRE: 'never' })
  expect(call.env).not.toHaveProperty('WINDIR')
  expect(process.env).toEqual({ SystemRoot: parent.SystemRoot })
})
