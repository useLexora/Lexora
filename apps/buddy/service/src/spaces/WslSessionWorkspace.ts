import type { BoundedContextFilesResult } from '../agent/resources/loadBoundedContextFiles'
import type { PathClassification } from '../permissions/classifyPath'
import type { SpaceRecord } from '../storage/spaceRepository'
import type { SpaceFileService } from './SpaceFileService'
import { Buffer } from 'node:buffer'
import { posix } from 'node:path'
import { PathClassificationError } from '../permissions/classifyPath'
import { BuddyServiceError } from '../rpc/runtimeRequest'

export class WslSessionWorkspace {
  readonly #space: SpaceRecord
  readonly #files: SpaceFileService
  readonly environment: NonNullable<SpaceRecord['wsl']> & { cwd: string }

  constructor(space: SpaceRecord, files: SpaceFileService) {
    if (!space.wsl || !space.primaryDirectory)
      throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
    this.#space = space
    this.#files = files
    this.environment = { ...space.wsl, cwd: space.primaryDirectory.canonicalRoot }
  }

  get cwd() {
    return this.environment.cwd
  }

  async shellTarget() {
    const target = await this.#files.wslShellTarget(this.target('.').target)
    const { workspace } = target
    if (workspace.distributionId !== this.environment.distributionId || workspace.uid !== this.environment.uid || workspace.home !== this.environment.home || workspace.user !== this.environment.user)
      throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
    return target
  }

  private target(input: string) {
    if (!input || input.includes('\\') || input.includes('\0') || input.split('/').includes('..'))
      throw new PathClassificationError('INVALID_PATH')
    const path = posix.resolve(this.cwd, input)
    const directory = [this.#space.primaryDirectory!, ...this.#space.additionalDirectories]
      .filter(binding => !binding.revokedAt && (binding.canonicalRoot === path || path.startsWith(`${binding.canonicalRoot.replace(/\/$/, '')}/`)))
      .sort((left, right) => right.canonicalRoot.length - left.canonicalRoot.length)[0]
    if (!directory)
      throw new PathClassificationError('INVALID_PATH')
    const target = { spaceId: this.#space.id, directoryId: directory.id, revision: directory.revision, path: posix.relative(directory.canonicalRoot, path) }
    return { directory, target }
  }

  async classify(input: string): Promise<PathClassification> {
    const { target, directory } = this.target(input)
    const { path, kind } = await this.#files.locate(target).catch((error: unknown) => {
      if (error instanceof Error && error.message === 'FILE_NOT_FOUND')
        throw new PathClassificationError('PATH_NOT_FOUND', { cause: error })
      throw error
    })
    return { canonicalPath: path, requestedPath: path, grantRoot: directory.canonicalRoot, grantId: directory.id, zone: directory.id === this.#space.primaryDirectory!.id ? 'workspace' : 'granted', isDirectory: kind === 'directory', isFile: kind === 'file' }
  }

  async list(input: string, cursor?: string) {
    return this.#files.list({ ...this.target(input).target, cursor })
  }

  async text(input: string) {
    return (await this.#files.readDocument(this.target(input).target)).text
  }

  async context(): Promise<BoundedContextFilesResult> {
    const path = posix.join(this.cwd, 'AGENTS.md')
    const diagnostics: BoundedContextFilesResult['diagnostics'] = []
    try {
      const result = await this.#files.read(this.target(path).target)
      if (result.sizeBytes > 64 * 1024)
        diagnostics.push({ code: 'CONTEXT_FILE_TOO_LARGE', message: 'Project instructions exceed 64 KiB.' })
      else if (result.text !== null && Buffer.byteLength(result.text) <= 64 * 1024)
        return { agentsFiles: [{ path, content: result.text }], diagnostics }
    }
    catch (error) {
      if (!(error instanceof Error && ['WSL_WORKSPACE_DIRECTORY_UNAVAILABLE', 'FILE_NOT_FOUND'].includes(error.message)))
        diagnostics.push({ code: 'CONTEXT_FILE_UNREADABLE', message: 'The project instructions could not be read.' })
    }
    return { agentsFiles: [], diagnostics }
  }
}
