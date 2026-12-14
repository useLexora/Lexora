import type { TerminalTarget } from '../../../shared/terminal/desktopTerminal'
import type { TerminalLaunchTarget } from '../../../shared/terminal/terminalLaunch'
import { resolveFilePath } from '../../../platform/filesystem/resolveFilePath'
import { terminalLaunchRpc } from '../../../shared/terminal/terminalLaunch'

interface TerminalLaunchOptions {
  request: (method: string, input: unknown) => Promise<unknown>
  pickDirectory: () => Promise<string | null>
}

export async function resolveTerminalLaunch(target: TerminalTarget | null | undefined, options: TerminalLaunchOptions): Promise<TerminalLaunchTarget | null> {
  if (target && target.kind !== 'directory') {
    const launch = terminalLaunchRpc.response.parse(await options.request(terminalLaunchRpc.method, terminalLaunchRpc.input.parse(target)))
    if (launch?.kind === 'wsl')
      return launch
    if (launch) {
      const directory = await resolveFilePath(launch.cwd, 'existing')
      if (!directory.isDirectory || directory.canonicalPath !== launch.cwd)
        throw new Error('DIRECTORY_NOT_AUTHORIZED')
      return launch
    }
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
