import type { TerminalLaunchFailure } from '../../../shared/terminal/desktopTerminal'
import type { TerminalLaunchTarget } from '../../../shared/terminal/terminalLaunch'
import { spawn } from 'node:child_process'
import process from 'node:process'
import { RuntimeRemoteError, RuntimeRequestTimeoutError } from '../../../platform/ipc/runtimeRpcPeer'
import bootstrap from '../../../platform/linuxWorkspace/workspace-runtime.sh?raw'
import { spawnLinuxTerminal } from '../../../platform/linuxWorkspace/workspaceRuntime'
import { createChildProcessEnvironment } from '../../../platform/process/childProcessEnvironment'
import { createToolchainEnvironment } from '../../../platform/process/toolchainEnvironment'
import { windowsProgramDataEnvironment } from '../../../platform/process/windowsHostShellDirectories'

function spawnLocalTerminal(executable: string, cwd: string) {
  const source = process.env
  const env = createChildProcessEnvironment({ source, additions: {
    ...createToolchainEnvironment(source),
    ...windowsProgramDataEnvironment(),
    SHELL: source.SHELL,
    ZDOTDIR: source.ZDOTDIR,
    STARSHIP_CONFIG: source.STARSHIP_CONFIG,
    NO_COLOR: source.NO_COLOR,
    DISPLAY: source.DISPLAY,
    WAYLAND_DISPLAY: source.WAYLAND_DISPLAY,
    SSH_AUTH_SOCK: source.SSH_AUTH_SOCK,
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
  } })
  return spawn(executable, [], { cwd, env, stdio: 'pipe', windowsHide: true })
}

export function launchTerminal(target: TerminalLaunchTarget, executable: () => string) {
  if (target.kind === 'local') {
    const child = spawnLocalTerminal(executable(), target.cwd)
    child.stderr.resume()
    return { child, startTimeoutMs: 15_000, failure: terminalLaunchFailure }
  }

  let child: ReturnType<typeof spawnLinuxTerminal>
  try {
    child = spawnLinuxTerminal(target.workspace, target.release, target.cwd, bootstrap)
  }
  catch (error) {
    if (target.kind === 'ssh')
      throw new Error('TERMINAL_START_FAILED')
    throw error
  }
  if (target.kind === 'ssh') {
    child.stderr.resume()
    return {
      child,
      startTimeoutMs: 120_000,
      failure: (error: unknown): TerminalLaunchFailure => {
        if (error instanceof Error && error.message === 'TERMINAL_START_TIMEOUT')
          return 'timeout'
        return child.exitCode === 7 ? 'sshIdentity' : 'sshRuntime'
      },
    }
  }
  let diagnostic = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (data: string) => {
    diagnostic = (diagnostic + data).slice(-256)
  })
  return {
    child,
    startTimeoutMs: 120_000,
    failure(error: unknown): TerminalLaunchFailure {
      if (error instanceof Error && error.message === 'TERMINAL_START_TIMEOUT')
        return 'timeout'
      switch (diagnostic.trim().split('\n').at(-1)) {
        case 'WSL_WORKSPACE_USER_CHANGED': return 'wslIdentity'
        case 'WSL_WORKSPACE_DIRECTORY_UNAVAILABLE': return 'wslDirectory'
        case 'WSL_RUNTIME_DAMAGED': return 'wslRuntime'
        default: return 'wslShell'
      }
    },
  }
}

export function terminalLaunchFailure(error: unknown): TerminalLaunchFailure {
  if (error instanceof RuntimeRequestTimeoutError)
    return 'timeout'
  const code = error instanceof RuntimeRemoteError && error.data && typeof error.data === 'object' && 'code' in error.data
    ? error.data.code
    : error instanceof Error ? error.message : null
  switch (code) {
    case 'WSL_WORKSPACE_USER_CHANGED': return 'wslIdentity'
    case 'WSL_WORKSPACE_DIRECTORY_UNAVAILABLE': return 'wslDirectory'
    case 'WSL_RUNTIME_UNAVAILABLE':
    case 'WORKSPACE_RUNTIME_REPAIR_REQUIRED': return 'wslRuntime'
    case 'SSH_HOST_DISABLED': return 'sshDisabled'
    case 'SSH_IDENTITY_CHANGED': return 'sshIdentity'
    case 'SSH_PASSWORD_REQUIRED': return 'sshPasswordRequired'
    case 'SSH_RUNTIME_UNAVAILABLE': return 'sshRuntime'
    case 'TERMINAL_START_TIMEOUT':
    case 'WSL_RUNTIME_TIMEOUT': return 'timeout'
    case 'DIRECTORY_NOT_AUTHORIZED':
    case 'DRAFT_CONFLICT':
    case 'SPACE_UNAVAILABLE':
    case 'PATH_NOT_FOUND': return 'directory'
    default: return 'failed'
  }
}
