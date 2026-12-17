import type { BuddyCapability } from '../agent/extensions/BuddyCapability'
import type { BuddyToolDisclosurePolicy } from '../agent/extensions/discovery/toolDiscoveryContract'
import type { SessionToolResults } from '../toolResults/SessionToolResults'
import type { WorkspaceShellContext } from './workspaceShellDispatch'
import { dirname } from 'node:path'
import { Type } from 'typebox'
import { Check } from 'typebox/value'
import { currentPlatform } from '../../../platform/currentPlatform'
import { BoundedFileReadError } from '../../../platform/filesystem/boundedFileError'
import { filePaths } from '../../../platform/filesystem/filePaths'
import { readStrictNativeBoundedFile } from '../../../platform/filesystem/nativeBoundedFile'
import { resolveFilePath } from '../../../platform/filesystem/resolveFilePath'
import { linuxToolOutputBytes } from '../agent/extensions/linuxFileExtension'
import { toPiToolGroup } from '../agent/extensions/piToolGroup'
import { createToolClassificationFailure } from '../approvals/toolClassification'
import { MAX_TOOL_RESULT_BYTES, toolResultNotice } from '../toolResults/SessionToolResults'
import { desktopReadOutput } from '../toolResults/toolResultContract'
import { runNativeShell } from './runNativeShell'
import { ShellOutput, shellOutputSchema } from './ShellOutput'
import { createWorkspaceShellDispatch } from './workspaceShellDispatch'

const { shell, read } = toPiToolGroup({
  name: 'lexora_desktop',
  description: 'Run a command or read a file on the local desktop, not the Linux workspace.',
  tools: [{ name: 'shell' }, { name: 'read' }],
})
const dialect = currentPlatform.shell
const label = dialect === 'powershell' ? 'Desktop PowerShell' : 'Desktop Bash'
const readParameters = Type.Object({
  path: Type.String({ minLength: 1, maxLength: 4096, description: 'Absolute local desktop path to a regular file, not a Linux workspace path.' }),
}, { additionalProperties: false })
const shellParameters = Type.Object({
  command: Type.String({ minLength: 1 }),
  timeout: Type.Optional(Type.Number({ exclusiveMinimum: 0, maximum: 2147483, description: 'Timeout in seconds, default 120.' })),
}, { additionalProperties: false })

export const DESKTOP_DISCLOSURE = {
  source: { kind: 'builtin', id: 'desktop', title: 'Desktop' },
  exposure: 'direct',
  keywords: 'host desktop command PowerShell Bash read file 宿主 桌面 命令 读取 文件',
  tools: [...currentPlatform.hostShellSupervision ? [{ ...shell, title: label }] : [], { ...read, title: 'Read a desktop file' }],
} as const satisfies BuddyToolDisclosurePolicy

function desktopPath(path: string) {
  if (/^[\\/]{2}/.test(path))
    throw new Error('INVALID_PATH')
  return filePaths.resolveInput(path)
}

export function createDesktopCapability(options: WorkspaceShellContext & {
  cwd: string
  toolResults: SessionToolResults
  receiptDirectory?: string
  assertPermit: (toolCallId: string, toolName: string, input: unknown) => void
}): BuddyCapability {
  const { cwd } = options
  const source = [shell.name, dialect, cwd]
  return {
    disclosure: [{ ...DESKTOP_DISCLOSURE, available: (_, name) => name !== shell.name || options.getProfile() !== 'read_only' }],
    async classify(event) {
      if (event.toolName === shell.name) {
        if (!currentPlatform.hostShellSupervision || !Check(shellParameters, event.input) || event.input.command.includes('\0'))
          return createToolClassificationFailure('VALIDATION_FAILED')
        return {
          executionTarget: 'desktop',
          access: 'execute',
          shellDialect: dialect,
          executionCwd: cwd,
          approval: {
            summary: `Run ${label} outside the sandbox`,
            reuse: { operation: [...source, event.input], source },
          },
        }
      }
      if (event.toolName !== read.name)
        return null
      if (!Check(readParameters, event.input))
        return createToolClassificationFailure('VALIDATION_FAILED')
      try {
        const path = desktopPath(event.input.path)
        const validate = async () => {
          const file = await resolveFilePath(path, 'existing')
          return file.isFile && filePaths.sensitiveKey(file.canonicalPath) === filePaths.sensitiveKey(path)
            ? null
            : createToolClassificationFailure('INVALID_PATH')
        }
        return await validate() ?? {
          executionTarget: 'desktop',
          executionCwd: cwd,
          access: 'read',
          paths: [{ mode: 'existing', path, fileSystem: 'desktop' }],
          approval: { summary: 'Read a local desktop file' },
          validateBeforeExecution: validate,
        }
      }
      catch {
        return createToolClassificationFailure('INVALID_PATH')
      }
    },
    mutationEffect: event => event.toolName === shell.name ? { kind: 'host', ownedProcess: true } : null,
    extension: {
      name: 'lexora-desktop',
      factory(pi) {
        pi.registerTool({
          ...read,
          label: 'Read a desktop file',
          description: 'Read one local desktop file up to 32 MiB without transferring it to Linux. Use a real absolute path, not a link. Returns a text preview and a temporary resultId for pagination, image reading or explicit copy.',
          parameters: readParameters,
          outputSchema: desktopReadOutput,
          async execute(toolCallId, input, signal) {
            options.assertPermit(toolCallId, read.name, input)
            const writer = options.toolResults.writer()
            if (!writer)
              throw new Error('RUN_CONTEXT_UNAVAILABLE')
            const path = desktopPath(input.path)
            const bytes = await readStrictNativeBoundedFile(dirname(path), path, MAX_TOOL_RESULT_BYTES, signal).catch((error: unknown) => {
              signal?.throwIfAborted()
              if (error instanceof BoundedFileReadError && error.code === 'BOUNDED_FILE_OUTPUT_LIMIT')
                throw new Error('DESKTOP_FILE_TOO_LARGE: The desktop file exceeds 32 MiB. No result was saved.', { cause: error })
              throw error
            })
            signal?.throwIfAborted()
            options.assertPermit(toolCallId, read.name, input)
            const result = writer.saveBytes(bytes, bytes.includes(0) ? 'application/octet-stream' : 'text/plain')
            if (!result)
              throw new Error('TOOL_RESULT_UNAVAILABLE')
            const page = result.kind === 'text' ? options.toolResults.readText(result.resultId) : null
            const text = [toolResultNotice([result]), ...page ? [JSON.stringify({ range: page.range, nextOffset: page.nextOffset }), page.text] : []].join('\n')
            return { content: [{ type: 'text', text }], details: { result, nextOffset: page?.nextOffset }, structuredContent: page ?? { ...result } }
          },
        })
        if (!currentPlatform.hostShellSupervision)
          return
        pi.registerTool({
          ...shell,
          label,
          description: `Run noninteractive ${label} as the desktop user outside the sandbox, not in WSL or SSH. Starts in a managed local scratch directory; use absolute desktop paths. No persistent background processes. Never use this as a fallback for a failed Linux command.`,
          parameters: shellParameters,
          outputSchema: shellOutputSchema,
          async execute(toolCallId, { command, timeout = 120 }, signal, onUpdate, context) {
            const dispatch = createWorkspaceShellDispatch(options, toolCallId, shell.name, signal)
            const output = new ShellOutput(linuxToolOutputBytes(context.model?.contextWindow), options.toolResults.writer())
            const { exitCode } = await runNativeShell(command, cwd, {
              signal: dispatch.signal,
              timeout,
              onData(data) {
                output.append(data, onUpdate && (text => onUpdate({ content: [{ type: 'text', text }], details: { shell: { dialect } } })))
              },
            }, {
              defaultDialect: dialect,
              receiptDirectory: options.receiptDirectory,
              onDispatched: dispatch.onDispatched,
              onSettlement: dispatch.onSettlement,
            }).catch((error: unknown) => {
              dispatch.checkOutcome(error)
              if (error instanceof Error && error.message.startsWith('timeout:'))
                throw new Error(output.finish(dialect, null, `${label} timed out after ${Number(timeout.toFixed(2))} seconds.`).content[0]!.text)
              throw error
            })
            return output.finish(dialect, exitCode, `${label}. Exit code ${exitCode}.`)
          },
        })
      },
    },
  }
}
