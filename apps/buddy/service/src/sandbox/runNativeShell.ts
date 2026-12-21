import type { BashOperations } from '@earendil-works/pi-coding-agent'
import type { OwnedProcessSettlement } from '../../../platform/process/supervisedShellProcess'
import type { ShellProgram } from '../../../shared/shell/shellProgram'
import process from 'node:process'
import { getPowerShellConfig, getShellConfig, SHELL_COMMAND_ENV_VAR } from '@earendil-works/pi-coding-agent'
import { buildHostShellInvocation, createShellProgramEnvironment } from '../../../platform/process/shellPrograms'
import { runSupervisedShellProcess } from '../../../platform/process/supervisedShellProcess'
import { createHostShellEnvironment } from '../../../platform/process/windowsHostShellDirectories'
import { resolveWindowsConsoleEncoding, wrapShellOutputCallback } from '../../../platform/process/windowsOutputEncoding'

export async function runNativeShell(command: string, cwd: string, execOptions: Parameters<BashOperations['exec']>[2], options: {
  defaultDialect: 'bash' | 'powershell'
  selected?: ShellProgram
  receiptDirectory?: string
  onDispatched?: () => void
  onSettlement: (settlement: OwnedProcessSettlement) => void
}) {
  const { selected, defaultDialect, ...supervision } = options
  const { environmentCommand, ...shell } = buildHostShellInvocation({
    selected,
    defaultDialect,
    command,
    resolveShell: bashPath => !bashPath && defaultDialect === 'powershell' ? getPowerShellConfig() : getShellConfig(bashPath),
  })
  const source = createHostShellEnvironment(execOptions.env ?? process.env)
  const environment = selected ? createShellProgramEnvironment(selected, source) : source
  if (environmentCommand !== undefined)
    environment[SHELL_COMMAND_ENV_VAR] = environmentCommand
  const output = wrapShellOutputCallback(execOptions.onData, { fallbackEncoding: await resolveWindowsConsoleEncoding() })
  try {
    return await runSupervisedShellProcess({ ...shell, cwd, environment }, {
      ...execOptions,
      ...supervision,
      onData: output.onData,
    })
  }
  finally {
    output.flush()
  }
}
