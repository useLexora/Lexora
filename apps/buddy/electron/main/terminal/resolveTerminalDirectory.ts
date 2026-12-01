import type { TerminalTarget } from '../../../shared/terminal/desktopTerminal'
import { resolveFilePath } from '../../../platform/filesystem/resolveFilePath'
import { terminalDirectoryRpc } from '../../../shared/terminal/terminalDirectory'

interface TerminalDirectoryOptions {
  request: (method: string, input: unknown) => Promise<unknown>
  pickDirectory: () => Promise<string | null>
}

export async function resolveTerminalDirectory(target: TerminalTarget | null | undefined, options: TerminalDirectoryOptions): Promise<string | null> {
  if (target && target.kind !== 'directory') {
    const cwd = terminalDirectoryRpc.response.parse(await options.request(terminalDirectoryRpc.method, terminalDirectoryRpc.input.parse(target)))
    if (cwd !== null) {
      const directory = await resolveFilePath(cwd, 'existing')
      if (!directory.isDirectory || directory.canonicalPath !== cwd)
        throw new Error('DIRECTORY_NOT_AUTHORIZED')
      return cwd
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
  return directory.canonicalPath
}
