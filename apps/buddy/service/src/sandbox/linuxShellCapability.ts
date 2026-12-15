import type { BuddyExecutionProfile } from '../../../shared/permissions/executionProfile'
import type { BuddyCapability } from '../agent/extensions/BuddyCapability'
import type { BuddyExtensionRunContext } from '../agent/extensions/BuddyExtensionRunContext'
import type { MutationCoordinator } from '../changes/MutationCoordinator'
import type { LinuxSessionWorkspace } from '../spaces/LinuxSessionWorkspace'
import { posix } from 'node:path'
import { truncateTail } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { runSupervisedShellProcess } from '../../../platform/process/supervisedShellProcess'
import { linuxWorkspaceKey, sameLinuxWorkspace } from '../../../shared/spaces/linuxWorkspace'
import { linuxToolOutputBytes } from '../agent/extensions/linuxFileExtension'
import { parseBashCommandList } from '../approvals/shell/bash/parseBashCommandList'

const DEFAULT_TIMEOUT_SECONDS = 120

function splitsWorkspacePath(command: string, cwd: string) {
  const index = command.indexOf(cwd)
  if (index < 0 || !cwd.includes(' '))
    return false
  const prefix = command.slice(0, index + cwd.length)
  const words = parseBashCommandList(prefix)?.at(-1)
  return words?.slice(-cwd.split(' ').length).join(' ') === cwd
}

export function createLinuxShellCapability(options: {
  workspace: Pick<LinuxSessionWorkspace, 'environment' | 'binding' | 'shellTarget'>
  getRunContext: () => BuddyExtensionRunContext | null
  getProfile: () => BuddyExecutionProfile
  mutations: MutationCoordinator
  assertExecutionAllowed: (run: BuddyExtensionRunContext) => void | Promise<void>
}): BuddyCapability {
  const { workspace, mutations } = options
  const environment = { ...workspace.environment }
  const { uid, user, home, cwd } = environment
  const name = 'lexora_host_shell'
  const ssh = 'alias' in environment
  const label = ssh ? 'SSH Bash' : 'WSL Bash'
  const host = ssh ? environment.alias : environment.distributionName
  const source = [name, linuxWorkspaceKey(environment), workspace.binding, cwd]
  const lastResult = new WeakMap<BuddyExtensionRunContext, string>()
  function repeated(run: BuddyExtensionRunContext, path: string, command: string, exitCode?: number | null, output?: string) {
    const current = JSON.stringify([path, command, exitCode, output])
    const previous = lastResult.get(run)
    lastResult.set(run, current)
    return current === previous
  }
  function directory(workdir: unknown) {
    if (typeof workdir !== 'string' || !workdir || workdir.includes('\0') || workdir.length > 4096)
      return null
    const path = posix.resolve(cwd, workdir)
    return path === cwd || path.startsWith(posix.join(cwd, '/')) ? path : null
  }
  return {
    disclosure: [{
      source: { kind: 'builtin', id: 'host', title: label },
      exposure: 'direct',
      keywords: `${label} Linux shell terminal command 终端 命令`,
      tools: [{ name }],
      available: () => options.getProfile() !== 'read_only',
    }],
    classify(event) {
      if (event.toolName !== name)
        return null
      const shellCwd = directory('workdir' in event.input ? event.input.workdir : undefined)
      if (!shellCwd)
        return { blocked: true, reason: 'INVALID_PATH' }
      return {
        access: 'execute',
        shellCwd,
        shellDialect: 'bash',
        approval: {
          summary: `Run Bash ${ssh ? 'over SSH' : 'in WSL 2'} (${user}@${host}, UID ${uid}) outside the sandbox`,
          reuse: { operation: [...source, event.input], source },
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
          description: 'Run Bash in workdir outside the sandbox. Set workdir instead of using cd. Quote paths containing spaces inside Bash. Background processes end at return. Output includes the tail of stdout and stderr.',
          parameters: Type.Object({
            workdir: Type.String({ minLength: 1, maxLength: 4096, description: 'Directory relative to the workspace root. Pass the project subfolder name including spaces, or "." for the root.' }),
            command: Type.String({ minLength: 1, description: 'Bash script relative to workdir. Run service checks as ONE script, e.g. server & pid=$!\ntrap \'kill "$pid"\' EXIT\nsleep 1\ncurl -fsS http://127.0.0.1:8080/ . A separate call cannot connect to that server.' }),
            timeout: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: `Timeout in seconds (default ${DEFAULT_TIMEOUT_SECONDS}). Increase it for long installs and builds.` })),
          }, { additionalProperties: false }),
          async execute(toolCallId, { command, workdir, timeout = DEFAULT_TIMEOUT_SECONDS }, signal, onUpdate, context) {
            const path = directory(workdir)
            if (!path)
              throw new Error('INVALID_PATH')
            const run = options.getRunContext()
            const invocation = mutations.getCurrentInvocation()
            if (!run || !invocation || invocation.runId !== run.runId)
              throw new Error('SHELL_INVOCATION_REQUIRED')
            if (splitsWorkspacePath(command, cwd)) {
              throw new Error(repeated(run, path, command)
                ? 'This identical command failed again before execution. Stop repeating it. Call ls with path "." to find the correct project folder. Use its exact name as workdir and pass only the command to run inside it.'
                : `No command ran. Bash split the unquoted workspace path ${JSON.stringify(cwd)} into multiple arguments. You are already in that directory. Replace the whole path with "." or set workdir to a relative project folder.`)
            }
            const profile = options.getProfile()
            if (profile === 'read_only')
              throw new Error('READ_ONLY_PROFILE')
            const assertCurrent = () => {
              if (options.getRunContext() !== run || options.getProfile() !== profile)
                throw new Error('SHELL_INVOCATION_EXPIRED')
            }
            await options.assertExecutionAllowed(run)
            const linux = await workspace.shellTarget()
            assertCurrent()
            if (!sameLinuxWorkspace(environment, linux.workspace))
              throw new Error('DIRECTORY_NOT_AUTHORIZED')
            const maxBytes = linuxToolOutputBytes(context.model?.contextWindow)
            const decoder = new TextDecoder()
            let buffer = ''
            let clipped = false
            let lastUpdate = 0
            function output() {
              const { content, truncated } = truncateTail(buffer, { maxBytes })
              const text = clipped || truncated ? `[Output truncated. Narrow the command or redirect output to a Linux file.]\n${content}` : content
              return { content: [{ type: 'text' as const, text }], details: { shell: { dialect: 'bash' }, truncated: clipped || truncated } }
            }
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
              signal: signal ? AbortSignal.any([signal, run.signal]) : run.signal,
              timeout,
              onData(data) {
                buffer += decoder.decode(data, { stream: true })
                if (buffer.length > 2 * maxBytes) {
                  clipped = true
                  buffer = buffer.slice(-maxBytes)
                }
                if (onUpdate && Date.now() - lastUpdate >= 100) {
                  onUpdate(output())
                  lastUpdate = Date.now()
                }
              },
              onDispatched() {
                assertCurrent()
                run.onToolExecutionPhase?.({ toolCallId, toolName: name, phase: 'executing', executionBasis: 'dispatch' })
              },
              async onSettlement(settlement) {
                if (settlement.launchState === 'authorized') {
                  await linux.authorizeDispatch()
                  assertCurrent()
                }
                if (!mutations.recordOwnedProcessSettlement({ ...settlement, invocationId: invocation.invocationId }))
                  throw new Error('SHELL_INVOCATION_EXPIRED')
              },
            }).catch((error: unknown) => {
              if (error instanceof Error && error.message === (ssh ? 'SSH_WORKSPACE_DIRECTORY_UNAVAILABLE' : 'WSL_WORKSPACE_DIRECTORY_UNAVAILABLE'))
                throw new Error(`${error.message}: ${JSON.stringify(path)} must exist and be accessible. Check ls from the workspace root before retrying.`)
              if (error instanceof Error && error.message.startsWith('timeout:'))
                throw new Error(`${output().content[0]!.text}\nCommand timed out after ${Number(timeout.toFixed(2))} seconds in ${JSON.stringify(path)}.`)
              throw error
            })
            buffer += decoder.decode()
            const result = output()
            if (!buffer)
              result.content = []
            const location = JSON.stringify(posix.relative(cwd, path) || '.')
            const status = [`Exit code ${exitCode}. Initial workdir ${location}.`]
            if (childrenReaped)
              status.push('Background processes were reaped at command exit. Any server started here is now stopped. To test it, restart it and send every request before the SAME script exits.')
            if (repeated(run, path, command, exitCode, buffer))
              status.push('The same command returned the same result again. Unless polling for a change, use a different approach or move on. Check quotes around filenames containing spaces.')
            result.content.push({ type: 'text', text: status.join(' ') })
            return { ...result, isError: exitCode !== 0, structuredContent: { exit_code: exitCode } }
          },
        })
      },
    },
  }
}
