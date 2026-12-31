import type { ExtensionMcpLaunchInput, PrepareMcpLaunch } from '../../../../shared/extensions/extensionMcpLaunch'
import type { McpServerRecord } from '../../storage/connectorRepository'
import { createHash } from 'node:crypto'
import { constants, lstatSync, realpathSync } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { basename, dirname, join, relative } from 'node:path'
import process from 'node:process'
import { isNativeMcpImage } from '../../../../platform/extensions/extensionMcpAssets'
import { extensionMcpLaunchRpc } from '../../../../shared/extensions/extensionMcpLaunch'
import { EXTENSION_FILE_LIMIT } from '../../../../shared/extensions/extensionPackageBudget'
import { McpClientError } from './mcpErrors'

export interface ManagedMcpLaunchOptions {
  extensionRoot?: string
  prepareMcpLaunch?: PrepareMcpLaunch
}

export function managedMcpProgramLocation(root: string, source: Pick<ExtensionMcpLaunchInput, 'extensionId' | 'revision'>, command: string) {
  const path = join(root, 'packages', source.extensionId, source.revision, command)
  return { path, cwd: dirname(path) }
}

export async function openManagedMcpProgram(options: ManagedMcpLaunchOptions, record: McpServerRecord, signal: AbortSignal) {
  const { extensionRoot, prepareMcpLaunch } = options
  if (!extensionRoot || !prepareMcpLaunch || !record.managed || !record.enabled || !record.executionConfirmedAt || record.credentialRef || record.cwd || record.args?.length !== 0)
    throw new McpClientError('MCP_ACCESS_DENIED')
  const { extensionId, contributionId, revision } = record.managed
  const input = extensionMcpLaunchRpc.input.parse({ extensionId, contributionId, revision, command: record.command })
  const { hash, environment } = await prepareMcpLaunch(input, signal)
  signal.throwIfAborted()
  const { path, cwd } = managedMcpProgramLocation(extensionRoot, input, input.command)
  const canonicalRoot = join(await realpath(dirname(extensionRoot)), basename(extensionRoot))
  const { path: expected } = managedMcpProgramLocation(canonicalRoot, input, input.command)
  const info = await lstat(path)
  if (!info.isFile() || info.nlink !== 1 || relative(expected, await realpath(path)) !== '' || info.size > EXTENSION_FILE_LIMIT)
    throw new McpClientError('MCP_ACCESS_DENIED')
  const handle = await open(path, process.platform === 'win32' ? 'r' : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== info.dev || stat.ino !== info.ino || stat.size !== info.size
      || (process.platform !== 'win32' && ((stat.mode & 0o7022) !== 0 || (stat.mode & 0o100) === 0))) {
      throw new McpClientError('MCP_ACCESS_DENIED')
    }
    const digest = createHash('sha256')
    const buffer = new Uint8Array(64 * 1024)
    let size = 0
    while (true) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, size)
      signal.throwIfAborted()
      if (!bytesRead)
        break
      if (size + bytesRead > stat.size || (!size && !isNativeMcpImage(buffer.subarray(0, bytesRead), input.command.split('/')[1]!)))
        throw new McpClientError('MCP_ACCESS_DENIED')
      size += bytesRead
      digest.update(buffer.subarray(0, bytesRead))
    }
    if (!size || size !== stat.size || digest.digest('hex') !== hash)
      throw new McpClientError('MCP_CONNECTOR_CHANGED')
    // Pin the verified inode across SDK version negotiation, including any disposable probe process.
    const command = process.platform === 'linux' ? `/proc/${process.pid}/fd/${handle.fd}` : path
    const assertCurrent = () => {
      // The SDK may have run a probe in between verification and the actual spawn.
      const current = lstatSync(path)
      if (!current.isFile() || current.dev !== stat.dev || current.ino !== stat.ino || current.nlink !== 1
        || current.size !== stat.size || current.ctimeMs !== stat.ctimeMs || current.mtimeMs !== stat.mtimeMs
        || relative(expected, realpathSync.native(path)) !== '') {
        throw new McpClientError('MCP_CONNECTOR_CHANGED')
      }
    }
    assertCurrent()
    return { command, cwd, environment, assertCurrent, close: () => handle.close() }
  }
  catch (error) {
    await handle.close()
    throw error
  }
}

export type ManagedMcpProgram = Awaited<ReturnType<typeof openManagedMcpProgram>>
