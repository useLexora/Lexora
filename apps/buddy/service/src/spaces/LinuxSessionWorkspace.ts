import type { Buffer } from 'node:buffer'
import type { LinuxUploadSource } from '../../../platform/linuxWorkspace/fileUpload'
import type { SpaceExecutionContext } from '../../../shared/conversation/space'
import type { LinuxWorkspace } from '../../../shared/spaces/linuxWorkspace'
import type { BoundedContextFilesResult } from '../agent/resources/loadBoundedContextFiles'
import type { PathClassification } from '../permissions/classifyPath'
import type { PermissionPathMode } from '../permissions/permissionContract'
import type { SpaceRecord } from '../storage/spaceRepository'
import type { LinuxTextPageOptions } from './linuxTextPage'
import type { LinuxFileSearch } from './LinuxWorkspaceRuntime'
import type { LinuxFileTarget, SpaceFileService } from './SpaceFileService'
import { posix } from 'node:path'
import { isPrivateLinuxPath } from '../../../platform/linuxWorkspace/workspaceDirectories'
import { FileReadError } from '../../../shared/files/fileReadError'
import { linuxWorkspaceOf } from '../../../shared/spaces/linuxWorkspace'
import { decodeReadText, detectBinaryReadFormat } from '../agent/files/readFileContent'
import { decodeText } from '../changes/changeFileContent'
import { PathClassificationError } from '../permissions/classifyPath'
import { BuddyServiceError } from '../rpc/runtimeRequest'
import { isLinuxFileMissing } from './linuxFileMutation'
import { LinuxTextPageReader } from './linuxTextPage'
import { linuxWorkspaceFailure } from './linuxWorkspaceFailure'
import { createSpaceExecutionContext } from './spaceExecutionContext'

export class LinuxSessionWorkspace {
  readonly #space: SpaceRecord
  readonly #files: SpaceFileService
  readonly #textPages = new LinuxTextPageReader()
  readonly environment: LinuxWorkspace & { cwd: string }
  readonly binding: SpaceExecutionContext

  constructor(space: SpaceRecord, files: SpaceFileService) {
    const workspace = linuxWorkspaceOf(space)
    const directory = space.primaryDirectory
    if (!workspace || space.revokedAt || !directory || directory.revokedAt || !posix.isAbsolute(directory.canonicalRoot) || isPrivateLinuxPath(workspace, directory.canonicalRoot))
      throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
    this.#space = space
    this.#files = files
    this.binding = createSpaceExecutionContext(space)
    this.environment = { ...workspace, cwd: directory.canonicalRoot }
  }

  get cwd() {
    return this.environment.cwd
  }

  async shellTarget() {
    return this.#files.linuxShellTarget(this.target('.'))
  }

  private target(input: string): LinuxFileTarget {
    if (!input || input.includes('\\') || input.includes('\0') || input.split('/').includes('..') || input.startsWith('//') || /^[a-z]:/i.test(input))
      throw new PathClassificationError('INVALID_PATH')
    const path = input === '~' || input.startsWith('~/') ? posix.join(this.environment.home, input.slice(1)) : posix.resolve(this.cwd, input)
    const directory = [this.#space.primaryDirectory!, ...this.#space.additionalDirectories]
      .filter(binding => !binding.revokedAt && (binding.canonicalRoot === path || path.startsWith(`${binding.canonicalRoot.replace(/\/$/, '')}/`)))
      .sort((left, right) => right.canonicalRoot.length - left.canonicalRoot.length)[0]
    if (!directory || isPrivateLinuxPath(this.environment, path))
      throw new PathClassificationError('INVALID_PATH')
    return {
      spaceId: this.#space.id,
      directoryId: directory.id,
      revision: directory.revision,
      path: posix.relative(directory.canonicalRoot, path),
      expected: { root: directory.canonicalRoot, workspace: this.environment, binding: this.binding },
    }
  }

  async checkDirectory(root: string, directoryId: string) {
    const target = this.target(root)
    if (target.path || target.directoryId !== directoryId || target.expected.root !== root)
      throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
    try {
      await this.#files.checkLinuxDirectory(target)
    }
    catch (error) {
      // Missing optional helpers must not block a conversation with no file dependencies.
      if (!(error instanceof Error) || error.message !== 'WORKSPACE_RUNTIME_REPAIR_REQUIRED')
        throw error
      const location = await this.#files.locate(target)
      if (location.kind !== 'directory' || location.path !== root)
        throw new Error('WSL_WORKSPACE_DIRECTORY_UNAVAILABLE')
    }
  }

  async classify(input: string, mode: PermissionPathMode = 'existing'): Promise<PathClassification> {
    const target = this.target(input)
    const location = await this.#files.locate(target).catch((error: unknown) => {
      const reason = linuxWorkspaceFailure(error)
      if (reason)
        throw Object.assign(new Error(reason, { cause: error }), { toolCallBlockReason: reason })
      if (!isLinuxFileMissing(error))
        throw error
      if (mode !== 'create' || !target.path)
        throw new PathClassificationError('PATH_NOT_FOUND', { cause: error })
      return { path: posix.join(target.expected.root, target.path), kind: null }
    })
    return {
      canonicalPath: location.path,
      requestedPath: location.path,
      grantRoot: target.expected.root,
      grantId: target.directoryId,
      zone: target.directoryId === this.#space.primaryDirectory!.id ? 'workspace' : 'granted',
      isDirectory: location.kind === 'directory',
      isFile: location.kind === 'file',
    }
  }

  async list(input: string, cursor?: string) {
    return this.#files.list({ ...this.target(input), cursor })
  }

  async bytes(input: string, maxBytes: number, signal?: AbortSignal): Promise<Buffer> {
    return this.#files.readLinuxBytes(this.target(input), maxBytes, signal)
  }

  private binaryTarget(input: string) {
    if (input.endsWith('/') || input.endsWith('/.'))
      throw new PathClassificationError('INVALID_PATH')
    return this.target(input)
  }

  /** 仅在已绑定的 Linux 目标新建文件，不覆盖已有路径。 */
  async writeBytes(input: string, bytes: Uint8Array, signal?: AbortSignal) {
    return this.#files.writeLinuxBytes(this.binaryTarget(input), bytes, signal)
  }

  async writeStream(input: string, source: LinuxUploadSource, signal?: AbortSignal) {
    return this.#files.writeLinuxStream(this.binaryTarget(input), source, signal)
  }

  async textPage(input: string, options: LinuxTextPageOptions, maxBytes: number, signal?: AbortSignal) {
    const file = await this.#files.openLinuxFile(this.target(input), signal)
    return this.#textPages.read(file, options, maxBytes, signal)
  }

  async text(input: string, signal?: AbortSignal) {
    const bytes = await this.bytes(input, 32 * 1024 * 1024, signal).catch((error: unknown) => {
      if (error instanceof FileReadError && error.code === 'FILE_TOO_LARGE')
        throw new Error('FILE_TOO_LARGE: Linux text reads are limited to 32 MiB.')
      throw error
    })
    if (detectBinaryReadFormat(bytes))
      throw new Error('FILE_UNSUPPORTED: Expected a text file.')
    if ((bytes[0] === 0xFF && bytes[1] === 0xFE) || (bytes[0] === 0xFE && bytes[1] === 0xFF))
      return decodeReadText(bytes)
    const text = decodeText(bytes)
    if (text === null)
      throw new Error('FILE_UNSUPPORTED: Expected UTF-8 or BOM-marked UTF-16 text.')
    return text
  }

  async grep(input: string, query: Omit<Extract<LinuxFileSearch, { kind: 'grep' }>, 'kind'>, signal?: AbortSignal) {
    return this.#files.searchLinuxFiles(this.target(input), { ...query, kind: 'grep' }, signal)
  }

  async find(input: string, query: Omit<Extract<LinuxFileSearch, { kind: 'find' }>, 'kind'>, signal?: AbortSignal) {
    return this.#files.searchLinuxFiles(this.target(input), { ...query, kind: 'find' }, signal)
  }

  async edit(input: string, transform: (text: string) => string, signal?: AbortSignal) {
    return this.#files.writeLinuxText(this.target(input), transform, signal)
  }

  async write(input: string, text: string, signal?: AbortSignal) {
    return this.#files.writeLinuxText(this.target(input), text, signal)
  }

  async context(): Promise<BoundedContextFilesResult> {
    const path = posix.join(this.cwd, 'AGENTS.md')
    const diagnostics: BoundedContextFilesResult['diagnostics'] = []
    try {
      const resources = await this.#files.linuxProjectResources(this.target('.'))
      const [result] = await resources.read(['AGENTS.md'], 64 * 1024)
      if (result === 'oversized') {
        diagnostics.push({ code: 'CONTEXT_FILE_TOO_LARGE', message: 'Project instructions exceed 64 KiB.' })
      }
      else if (!result || result === 'unreadable') {
        diagnostics.push({ code: 'CONTEXT_FILE_UNREADABLE', message: 'The project instructions could not be read.' })
      }
      else if (result !== 'missing') {
        const content = decodeText(result.bytes)
        if (content !== null)
          return { agentsFiles: [{ path, content }], diagnostics }
      }
    }
    catch (error) {
      if (!isLinuxFileMissing(error))
        diagnostics.push({ code: 'CONTEXT_FILE_UNREADABLE', message: 'The project instructions could not be read.' })
    }
    return { agentsFiles: [], diagnostics }
  }
}
