import type { BuddyCapability } from '../agent/extensions/BuddyCapability'
import type { BuddyExtensionRunContext } from '../agent/extensions/BuddyExtensionRunContext'
import type { BuddyToolDisclosurePolicy } from '../agent/extensions/discovery/toolDiscoveryContract'
import type { LinuxSessionWorkspace } from '../spaces/LinuxSessionWorkspace'
import type { SessionToolResults } from '../toolResults/SessionToolResults'
import type { WorkspaceShellContext } from './workspaceShellDispatch'
import { posix } from 'node:path'
import { Type } from 'typebox'
import { runSupervisedShellProcess } from '../../../platform/process/supervisedShellProcess'
import { linuxWorkspaceKey, sameLinuxWorkspace } from '../../../shared/spaces/linuxWorkspace'
import { linuxToolOutputBytes } from '../agent/extensions/linuxFileExtension'
import { ShellOutput, shellOutputSchema } from './ShellOutput'
import { createWorkspaceShellDispatch } from './workspaceShellDispatch'

const DEFAULT_TIMEOUT_SECONDS = 120

export const LINUX_SHELL_DISCLOSURE = {
  source: { kind: 'builtin', id: 'workspace_shell', title: 'Linux workspace shell' },
  exposure: 'direct',
  keywords: 'SSH WSL Linux shell terminal command 终端 命令',
  tools: [{ name: 'lexora_host_shell', title: 'WSL / SSH Bash' }],
} as const satisfies BuddyToolDisclosurePolicy

export function createLinuxShellCapability(options: WorkspaceShellContext & {
  workspace: Pick<LinuxSessionWorkspace, 'environment' | 'binding' | 'shellTarget'>
  toolResults?: SessionToolResults
}): BuddyCapability {
  const { workspace } = options
  const environment = { ...workspace.environment }
  const { uid, user, home, cwd } = environment
  const { name } = LINUX_SHELL_DISCLOSURE.tools[0]
  const ssh = 'alias' in environment
  const label = ssh ? 'SSH Bash' : 'WSL Bash'
  const host = ssh ? environment.alias : environment.distributionName
  const source = [name, linuxWorkspaceKey(environment), workspace.binding, cwd]
  const lastResult = new WeakMap<BuddyExtensionRunContext, string>()
  function repeated(run: BuddyExtensionRunContext, path: string, command: string, exitCode: number | null, output: string) {
    const current = JSON.stringify([path, command, exitCode, output])
    const previous = lastResult.get(run)
    lastResult.set(run, current)
    return current === previous
  }
  function directory(workdir: unknown) {
    if (typeof workdir !== 'string' || !workdir || workdir.includes('\0') || workdir.length > 4096)
      return null
    return posix.resolve(cwd, workdir)
  }
  return {
    disclosure: [{
      ...LINUX_SHELL_DISCLOSURE,
      tools: [{ name, title: label }],
      available: () => options.getProfile() !== 'read_only',
    }],
    classify(event) {
      if (event.toolName !== name)
        return null
      const shellCwd = directory('workdir' in event.input ? event.input.workdir : undefined)
      if (!shellCwd)
        return { blocked: true, reason: 'INVALID_PATH' }
      return {
        executionTarget: 'workspace',
        access: 'execute',
        executionCwd: shellCwd,
        shellDialect: 'bash',
        approval: {
          summary: `Run Bash ${ssh ? 'over SSH' : 'in WSL 2'} (${user}@${host}, UID ${uid}) outside the sandbox`,
          reuse: { operation: [...source, shellCwd, event.input], source: [...source, shellCwd] },
        },
      }
    },
    mutationEffect: event => event.toolName === name ? { kind: 'host', ownedProcess: true } : null,
    extension: {
      name: ssh ? 'lexora-ssh-shell' : 'lexora-wsl-shell',
      factory(pi) {
        pi.registerTool({
          name,
          label,
          description: 'Run noninteractive Bash as the selected Linux user outside the sandbox. Each call starts in workdir. Background processes end at return. Output includes the tail of stdout and stderr.',
          outputSchema: shellOutputSchema,
          parameters: Type.Object({
            workdir: Type.String({ minLength: 1, maxLength: 4096, description: 'Initial Linux directory, absolute or relative to the workspace. Use "." for the workspace root.' }),
            command: Type.String({ minLength: 1, description: 'Bash script. Quote paths containing spaces.' }),
            timeout: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: `Timeout in seconds (default ${DEFAULT_TIMEOUT_SECONDS}). Increase it for long installs and builds.` })),
          }, { additionalProperties: false }),
          async execute(toolCallId, { command, workdir, timeout = DEFAULT_TIMEOUT_SECONDS }, signal, onUpdate, context) {
            const path = directory(workdir)
            if (!path)
              throw new Error('INVALID_PATH')
            const dispatch = createWorkspaceShellDispatch(options, toolCallId, name, signal)
            const { run } = dispatch
            const linux = await workspace.shellTarget()
            dispatch.assertCurrent()
            if (!sameLinuxWorkspace(environment, linux.workspace))
              throw new Error('DIRECTORY_NOT_AUTHORIZED')
            const maxBytes = linuxToolOutputBytes(context.model?.contextWindow)
            const output = new ShellOutput(maxBytes, options.toolResults?.writer())
            const { exitCode, childrenReaped } = await runSupervisedShellProcess({
              shell: '/bin/bash',
              args: ['--login', '-c'],
              command: `builtin cd -P -- "$LEXORA_WORKDIR" && [[ "$PWD" == "$LEXORA_WORKDIR" ]] || exit 1\nunset LEXORA_WORKDIR\n${command}`,
              cwd: path,
              environment: {
                HOME: home,
                USER: user,
                LOGNAME: user,
                SHELL: '/bin/bash',
                LEXORA_WORKDIR: path,
                LANG: 'C.UTF-8',
                GIT_CONFIG_COUNT: '1',
                GIT_CONFIG_KEY_0: 'core.quotePath',
                GIT_CONFIG_VALUE_0: 'false',
                PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
              },
            }, {
              linux,
              signal: dispatch.signal,
              timeout,
              onData(data) {
                output.append(data, onUpdate && (text => onUpdate({ content: [{ type: 'text', text }], details: { shell: { dialect: 'bash' } } })))
              },
              onDispatched: dispatch.onDispatched,
              async onSettlement(settlement) {
                if (settlement.launchState === 'authorized') {
                  await linux.authorizeDispatch()
                  dispatch.assertCurrent()
                }
                dispatch.onSettlement(settlement)
              },
            }).catch((error: unknown) => {
              dispatch.checkOutcome(error)
              if (error instanceof Error && error.message === (ssh ? 'SSH_WORKSPACE_DIRECTORY_UNAVAILABLE' : 'WSL_WORKSPACE_DIRECTORY_UNAVAILABLE'))
                throw new Error(`WORKSPACE_DIRECTORY_UNAVAILABLE: ${JSON.stringify(path)} was not accessible as the initial directory. Check it from a known working directory.`, { cause: error })
              if (error instanceof Error && error.message.startsWith('timeout:'))
                throw new Error(output.finish('bash', null, `Command timed out after ${Number(timeout.toFixed(2))} seconds in ${JSON.stringify(path)}.`).content[0]!.text)
              throw error
            })
            const location = JSON.stringify(posix.isAbsolute(workdir) ? path : posix.relative(cwd, path) || '.')
            const status = [`Exit code ${exitCode}. Initial workdir ${location}.`]
            if (childrenReaped)
              status.push('Background processes were reaped at command exit. Any server started here is now stopped. To test it, restart it and send every request before the SAME script exits.')
            if (repeated(run, path, command, exitCode, output.tail))
              status.push('The same command returned the same result again. Unless polling for a change, use a different approach or move on. Check quotes around filenames containing spaces.')
            return output.finish('bash', exitCode, status.join(' '))
          },
        })
      },
    },
  }
}
