import { existsSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import process from 'node:process'

export const SHELL_COMMAND_ENV_VAR = 'LEXORA_BASH_COMMAND'

export function getShellConfig(selected?: string) {
  const shell = selected ?? (existsSync('/bin/bash') ? '/bin/bash' : 'bash')
  if (process.platform !== 'win32')
    return { shell, args: ['-c'] }
  // Carry multiline Windows Git Bash input separately from argv. The
  // process must remove the command variable before starting descendants.
  const runner = 'eval -- "unset LEXORA_BASH_COMMAND; $LEXORA_BASH_COMMAND"'
  return { shell, args: ['-c', runner], commandTransport: 'env' as const }
}

export function getPowerShellConfig() {
  const { PI_POWERSHELL_PATH: selected, ProgramFiles, SystemRoot, PATH } = process.env
  const directories = (PATH ?? '').split(delimiter).filter(isAbsolute)
  const shell = selected ?? [
    ...directories.map(dir => join(dir, 'pwsh.exe')),
    ...ProgramFiles ? [join(ProgramFiles, 'PowerShell', '7', 'pwsh.exe')] : [],
    ...directories.map(dir => join(dir, 'powershell.exe')),
    ...SystemRoot ? [join(SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')] : [],
  ].find(existsSync)
  if (!shell || !isAbsolute(shell) || !existsSync(shell))
    throw new Error('PowerShell executable unavailable')
  return { shell, args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command'] }
}
