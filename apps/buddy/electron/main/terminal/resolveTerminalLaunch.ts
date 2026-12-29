import type { SshHostStore } from '../../../platform/ssh/sshHosts'
import type { WorkspaceRuntimeTarget } from '../../../shared/releases/workspaceRuntime'
import type { SshWorkspace } from '../../../shared/spaces/linuxWorkspace'
import type { DeviceTerminalTarget, TerminalTarget } from '../../../shared/terminal/desktopTerminal'
import type { TerminalLaunchTarget } from '../../../shared/terminal/terminalLaunch'
import { resolveFilePath } from '../../../platform/filesystem/resolveFilePath'
import bootstrap from '../../../platform/linuxWorkspace/workspace-runtime.sh?raw'
import { inspectWslDirectory, prepareReleasedLinuxRuntime, prepareReleasedWslRuntime } from '../../../platform/linuxWorkspace/workspaceRuntime'
import { probeSshWorkspace } from '../../../platform/ssh/sshTransport'
import { sameLinuxWorkspace } from '../../../shared/spaces/linuxWorkspace'
import { terminalLaunchRpc } from '../../../shared/terminal/terminalLaunch'

interface DeviceTerminalLaunchOptions extends Pick<Parameters<typeof prepareReleasedLinuxRuntime>[0], 'get' | 'settings'> {
  homeDirectory: () => string
  confirmSshInstall: (workspace: SshWorkspace, target: WorkspaceRuntimeTarget, size: number, version: string) => Promise<boolean>
  sshHosts: Pick<SshHostStore, 'login' | 'authorize'>
  runtimeDirectory: string
  developmentDirectory?: string
  version: string
  signal: AbortSignal
}

interface TerminalLaunchOptions {
  request: (method: string, input: unknown) => Promise<unknown>
  pickDirectory: () => Promise<string | null>
  device?: DeviceTerminalLaunchOptions
}

async function resolveDeviceTerminalLaunch(target: DeviceTerminalTarget, options: DeviceTerminalLaunchOptions): Promise<TerminalLaunchTarget | null> {
  if (target.kind === 'local') {
    const directory = await resolveFilePath(options.homeDirectory(), 'existing')
    if (!directory.isDirectory)
      throw new Error('DIRECTORY_NOT_AUTHORIZED')
    return { kind: 'local', cwd: directory.canonicalPath }
  }
  if (target.kind === 'ssh') {
    try {
      const login = await options.sshHosts.login(target)
      const workspace = await probeSshWorkspace(target.alias, options.signal, login)
      const authorize = () => options.sshHosts.authorize(workspace, true, target.binding)
      await authorize()
      const runtime = await prepareReleasedLinuxRuntime({
        workspace,
        bootstrap,
        version: options.version,
        directory: options.runtimeDirectory,
        developmentDirectory: options.developmentDirectory,
        signal: options.signal,
        get: options.get,
        settings: options.settings,
        async confirmInstall(arch, size, version) {
          options.signal.throwIfAborted()
          if (!await options.confirmSshInstall(workspace, arch, size, version))
            throw new Error('SSH_INSTALL_CANCELED')
          options.signal.throwIfAborted()
          await authorize()
        },
      })
      if (!('ssh' in runtime) || !sameLinuxWorkspace(runtime.ssh, workspace) || runtime.uid !== workspace.uid)
        throw new Error('SSH_IDENTITY_CHANGED')
      await authorize()
      return { kind: 'ssh', workspace, cwd: workspace.home, release: runtime.release }
    }
    catch (error) {
      const code = error instanceof Error ? error.message : null
      if (code === 'SSH_INSTALL_CANCELED')
        return null
      if (code === 'SSH_HOST_DISABLED' || code === 'SSH_IDENTITY_CHANGED' || code === 'SSH_PASSWORD_REQUIRED')
        throw error
      if (code === 'WSL_RUNTIME_TIMEOUT')
        throw new Error('TERMINAL_START_TIMEOUT')
      throw new Error('SSH_RUNTIME_UNAVAILABLE')
    }
  }
  try {
    const runtime = await prepareReleasedWslRuntime({
      distributionId: target.distributionId,
      bootstrap,
      version: options.version,
      directory: options.runtimeDirectory,
      developmentDirectory: options.developmentDirectory,
      mode: 'inspect',
      signal: options.signal,
    })
    const page = await inspectWslDirectory(runtime.distribution, runtime.uid, '~', null, bootstrap, options.signal)
    if (page.workspace.uid !== runtime.uid)
      throw new Error('WSL_WORKSPACE_USER_CHANGED')
    return { kind: 'wsl', workspace: page.workspace, cwd: page.workspace.home, release: runtime.release }
  }
  catch (error) {
    const code = error instanceof Error ? error.message : null
    if (code === 'WSL_WORKSPACE_USER_CHANGED' || code === 'WSL_WORKSPACE_DIRECTORY_UNAVAILABLE')
      throw error
    if (code === 'WSL_RUNTIME_TIMEOUT')
      throw new Error('TERMINAL_START_TIMEOUT')
    throw new Error('WSL_RUNTIME_UNAVAILABLE')
  }
}

export async function resolveTerminalLaunch(target: TerminalTarget | null | undefined, options: TerminalLaunchOptions): Promise<TerminalLaunchTarget | null> {
  if (target && (target.kind === 'local' || target.kind === 'ssh' || target.kind === 'wsl')) {
    if (!options.device)
      throw new Error('DIRECTORY_NOT_AUTHORIZED')
    return resolveDeviceTerminalLaunch(target, options.device)
  }
  if (target && target.kind !== 'directory') {
    const launch = terminalLaunchRpc.response.parse(await options.request(terminalLaunchRpc.method, terminalLaunchRpc.input.parse(target)))
    if (launch?.kind === 'local') {
      const directory = await resolveFilePath(launch.cwd, 'existing')
      if (!directory.isDirectory || directory.canonicalPath !== launch.cwd)
        throw new Error('DIRECTORY_NOT_AUTHORIZED')
    }
    if (launch)
      return launch
    if (target.kind !== 'draft' || target.spaceId !== null)
      throw new Error('DIRECTORY_NOT_AUTHORIZED')
  }
  const selected = await options.pickDirectory()
  if (selected === null)
    return null
  const directory = await resolveFilePath(selected, 'existing')
  if (!directory.isDirectory)
    throw new Error('DIRECTORY_NOT_AUTHORIZED')
  return { kind: 'local', cwd: directory.canonicalPath }
}
