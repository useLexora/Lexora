import type { BuddyCapability } from '../agent/extensions/BuddyCapability'
import type { BuddyToolDisclosurePolicy } from '../agent/extensions/discovery/toolDiscoveryContract'
import type { ReferenceSnapshotAccess } from '../conversations/ReferenceSnapshotAccess'
import type { SessionToolResults } from '../toolResults/SessionToolResults'
import type { WorkspaceShellContext } from './workspaceShellDispatch'
import { dirname } from 'node:path'
import process from 'node:process'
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
import { bindDesktopReference } from '../attachments/desktopReference'
import { referenceIdentityFields } from '../conversations/referenceSnapshotToolContract'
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
  desktopReference: Type.Optional(Type.Object(referenceIdentityFields, {
    additionalProperties: false,
    description: `Binds the selected original’s verified path to ${dialect === 'powershell' ? '$env:LEXORA_INPUT_FILE' : '"$LEXORA_INPUT_FILE"'} for this command only. Accepts a desktopReference, not a snapshot.`,
  })),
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
  bindDesktop?: ReferenceSnapshotAccess['bindDesktop']
  toolResults: SessionToolResults
  receiptDirectory?: string
  assertPermit: (toolCallId: string, toolName: string, input: unknown) => void
}): BuddyCapability {
  const { cwd } = options
  const source = [shell.name, dialect, cwd]
  return {
    disclosure: [{ ...DESKTOP_DISCLOSURE, available: (_, name) => name !== shell.name || options.getProfile() !== 'read_only' }],
    async classify(event, signal) {
      if (event.toolName === shell.name) {
        if (!currentPlatform.hostShellSupervision || !Check(shellParameters, event.input) || event.input.command.includes('\0'))
          return createToolClassificationFailure('VALIDATION_FAILED')
        const reference = event.input.desktopReference
        let binding: ReturnType<ReferenceSnapshotAccess['bindDesktop']> | undefined
        if (reference) {
          try {
            binding = options.bindDesktop?.(reference, signal)
            if (!binding)
              return createToolClassificationFailure('REFERENCE_NOT_AUTHORIZED')
          }
          catch {
            signal.throwIfAborted()
            return createToolClassificationFailure('REFERENCE_NOT_AUTHORIZED')
          }
        }
        const identity = binding ? [...source, reference, binding.desktop.desktopVersion] : source
        return {
          executionTarget: 'desktop',
          access: 'execute',
          shellDialect: dialect,
          executionCwd: cwd,
          approval: {
            summary: `Run ${label} outside the sandbox${binding ? ` with ${binding.desktop.localReference.name}` : ''}`,
            reuse: { operation: [...identity, event.input], source: identity },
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
          description: `Run noninteractive ${label} as the desktop user outside the sandbox. Each call starts in a local scratch directory. Background processes end at return.`,
          parameters: shellParameters,
          outputSchema: shellOutputSchema,
          async execute(toolCallId, input, signal, onUpdate, context) {
            const { command, timeout = 120, desktopReference } = input
            const dispatch = createWorkspaceShellDispatch(options, toolCallId, shell.name, signal)
            const binding = desktopReference && options.bindDesktop?.(desktopReference, dispatch.signal)
            if (desktopReference && !binding)
              throw new Error('REFERENCE_NOT_AUTHORIZED')
            const output = new ShellOutput(linuxToolOutputBytes(context.model?.contextWindow), options.toolResults.writer())
            const { exitCode } = await runNativeShell(command, cwd, {
              env: binding ? { ...process.env, LEXORA_INPUT_FILE: binding.desktop.localReference.path } : undefined,
              signal: dispatch.signal,
              timeout,
              onData(data) {
                output.append(data, onUpdate && (text => onUpdate({ content: [{ type: 'text', text }], details: { shell: { dialect } } })))
              },
            }, {
              defaultDialect: dialect,
              receiptDirectory: options.receiptDirectory,
              onDispatched: dispatch.onDispatched,
              async onSettlement(settlement) {
                if (binding && settlement.launchState === 'authorized') {
                  const { localReference, desktopVersion } = binding.desktop
                  await bindDesktopReference(localReference, desktopVersion)
                  binding.assertCurrent(dispatch.signal)
                }
                dispatch.onSettlement(settlement)
              },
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
