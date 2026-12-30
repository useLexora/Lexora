import type { LinuxFileSearch, PreparedLinuxRuntime } from '../../../platform/linuxWorkspace/workspaceRuntime'
import type { SshPasswordAccess } from '../../../platform/ssh/sshHosts'
import type { DownloadSettings } from '../../../shared/network/downloadSettings'
import type { LinuxWorkspace, SshHostUpdate } from '../../../shared/spaces/linuxWorkspace'
import type { RuntimeAccessRequest, RuntimeAccessResult } from '../../../shared/spaces/workspaceRuntimeAccess'
import { join, posix } from 'node:path'
import process from 'node:process'
import buddyVersion from '../../../buddy.version.json'
import bootstrap from '../../../platform/linuxWorkspace/workspace-runtime.sh?raw'
import { isPrivateLinuxPath } from '../../../platform/linuxWorkspace/workspaceDirectories'
import { workspaceFailure } from '../../../platform/linuxWorkspace/workspaceFailure'
import { inspectLinuxInstallation, linuxFileUpload, prepareReleasedLinuxRuntime, readLinuxFileBytes, resolveSshFileOwner, searchLinuxDirectory, searchLinuxFiles, spawnLinuxFileService } from '../../../platform/linuxWorkspace/workspaceRuntime'
import { cachedRuntime } from '../../../platform/linuxWorkspace/workspaceRuntimeCache'
import { SshHostStore } from '../../../platform/ssh/sshHosts'
import { linuxWorkspaceKey } from '../../../shared/spaces/linuxWorkspace'
import { NativeFileEngine } from '../files/NativeFileEngine'

export type { LinuxFileSearch }

const recommended = buddyVersion.version

interface RuntimeAccess extends Pick<RuntimeAccessRequest, 'install' | 'feature'> {
  validate: () => void
  detach: (engine: NativeFileEngine) => void
  signal?: AbortSignal
}

interface Connection {
  workspace: LinuxWorkspace
  controller: AbortController
  pending?: Promise<PreparedLinuxRuntime>
  runtime?: PreparedLinuxRuntime
  engine?: Promise<NativeFileEngine>
}

export class LinuxWorkspaceRuntime {
  readonly #hosts: SshHostStore
  readonly #connections = new Map<string, Connection>()
  readonly #closing = new AbortController()
  readonly #buddyHome: string
  readonly #profileId: string
  readonly #developmentDirectory?: string
  readonly #getDownloadSettings?: () => Promise<DownloadSettings>

  constructor(buddyHome: string, profileId: string, developmentDirectory?: string, sshPasswords?: Omit<SshPasswordAccess, 'helper'>, getDownloadSettings?: () => Promise<DownloadSettings>) {
    this.#getDownloadSettings = getDownloadSettings
    this.#developmentDirectory = developmentDirectory
    this.#buddyHome = buddyHome
    this.#profileId = profileId
    this.#hosts = new SshHostStore(buddyHome, undefined, sshPasswords
      ? {
          helper: process.env.LEXORA_BUDDY_SSH_ASKPASS ?? '',
          ...sshPasswords,
        }
      : undefined)
  }

  async updateSshHost(change: SshHostUpdate, detach: (engine: NativeFileEngine) => void) {
    await this.#hosts.update(change)
    if (change.action === 'disable' || change.action === 'remove' || change.action === 'disconnect') {
      const stops = []
      for (const [key, connection] of this.#connections) {
        if ('alias' in connection.workspace && connection.workspace.alias === change.alias) {
          this.#connections.delete(key)
          stops.push(this.close(connection, detach))
        }
      }
      await Promise.allSettled(stops)
    }
    return null
  }

  async authorize(workspace: LinuxWorkspace) {
    if ('alias' in workspace)
      await this.#hosts.authorize(workspace)
    this.#closing.signal.throwIfAborted()
  }

  get #cacheDirectory() {
    return join(this.#buddyHome, '..', 'cache', 'workspace-runtime')
  }

  async access(workspace: LinuxWorkspace, access: RuntimeAccess): Promise<RuntimeAccessResult> {
    const { validate, install, signal, feature } = access
    await this.authorize(workspace)
    validate()
    const inventory = await inspectLinuxInstallation(workspace, recommended, bootstrap, signal)
    const { target, status } = inventory
    signal?.throwIfAborted()
    validate()
    if (install && install !== target)
      return { status: 'failed', reason: 'identity' }
    if (!install && !inventory.candidates.length) {
      if (status === 'update')
        return { status, target }
      if (status === 'install') {
        const cached = !feature && await cachedRuntime(this.#cacheDirectory, recommended, target)
        validate()
        return { status, target, ...cached && { cached: true as const } }
      }
    }
    try {
      const { runtime } = await this.connect(workspace, { ...access, inventory })
      signal?.throwIfAborted()
      validate()
      const { version } = runtime.release
      if (feature && !runtime.extensions?.has(feature)) {
        return version === recommended
          ? { status: 'failed', reason: 'unsupported' }
          : { status: 'update', target, feature }
      }
      return version === recommended ? { status: 'ready' } : { status: 'ready', optionalUpdate: { version, recommended, target } }
    }
    catch (error) {
      if (error instanceof Error && error.message === 'WORKSPACE_RUNTIME_BUSY')
        return { status: 'failed', reason: 'busy' }
      if (error instanceof Error && error.message === 'WORKSPACE_RUNTIME_REPAIR_REQUIRED')
        return { status: 'repair', target }
      const reason = workspaceFailure(error)
      if (reason === 'download' || reason === 'release' || reason === 'verification')
        return { status: 'failed', reason, target }
      throw error
    }
  }

  private async connect(workspace: LinuxWorkspace, access?: RuntimeAccess & { inventory: Awaited<ReturnType<typeof inspectLinuxInstallation>> }): Promise<{ connection: Connection, runtime: PreparedLinuxRuntime }> {
    await this.authorize(workspace)
    const key = linuxWorkspaceKey(workspace)
    const connection: Connection = this.#connections.get(key) ?? { workspace, controller: new AbortController() }
    if (access?.install && connection.pending) {
      await connection.pending.catch(() => {})
      access.signal?.throwIfAborted()
      access.validate()
      return this.connect(workspace, access)
    }
    if (!connection.pending && (!connection.runtime || access)) {
      this.#connections.set(key, connection)
      connection.pending = prepareReleasedLinuxRuntime({
        workspace,
        bootstrap,
        version: recommended,
        directory: this.#cacheDirectory,
        inventory: access?.inventory,
        validate: access?.validate,
        mode: !access?.install ? 'inspect' : access.inventory.status === 'install' && !access.feature ? 'reuse' : 'recommended',
        developmentDirectory: this.#developmentDirectory,
        settings: this.#getDownloadSettings,
        confirmInstall: async (arch) => {
          if (!access?.install)
            throw new Error('WORKSPACE_RUNTIME_REPAIR_REQUIRED')
          if (access.install !== arch)
            throw new Error('WSL_RUNTIME_TARGET_CHANGED')
          await this.authorize(workspace)
          access.signal?.throwIfAborted()
          access.validate()
        },
        signal: access?.signal ? AbortSignal.any([connection.controller.signal, access.signal]) : connection.controller.signal,
      }).then(async (runtime) => {
        access?.signal?.throwIfAborted()
        access?.validate()
        if (connection.engine && connection.runtime?.release.sha256 !== runtime.release.sha256) {
          const old = await connection.engine
          if (old.busy || !access)
            throw new Error('WORKSPACE_RUNTIME_BUSY')
          access.detach(old)
          connection.engine = undefined
          connection.runtime = runtime
          await old.dispose()
          return runtime
        }
        connection.runtime = runtime
        return runtime
      }).catch((error: unknown) => {
        if (!connection.runtime && this.#connections.get(key) === connection)
          this.#connections.delete(key)
        throw error
      }).finally(() => {
        connection.pending = undefined
      })
    }
    const runtime = !access && connection.runtime ? connection.runtime : await connection.pending!
    await this.authorize(workspace)
    connection.controller.signal.throwIfAborted()
    return { connection, runtime }
  }

  async prepare(workspace: LinuxWorkspace): Promise<PreparedLinuxRuntime & { connectionSignal?: AbortSignal }> {
    const { runtime, connection } = await this.connect(workspace)
    return { ...runtime, connectionSignal: connection.controller.signal }
  }

  async files(workspace: LinuxWorkspace): Promise<NativeFileEngine> {
    const { connection } = await this.connect(workspace)
    const { signal } = connection.controller
    signal.throwIfAborted()
    connection.engine ??= this.open(connection.runtime!, workspace, signal).catch((error: unknown) => {
      connection.engine = undefined
      throw error
    })
    const engine = await connection.engine
    await this.authorize(workspace)
    signal.throwIfAborted()
    return engine
  }

  async search(workspace: LinuxWorkspace, root: string, start: string, term: string, deep: boolean, entryKind?: 'file' | 'directory') {
    const { runtime, connection } = await this.connect(workspace)
    const entries = await searchLinuxDirectory(runtime, bootstrap, root, start, term, deep, connection.controller.signal, entryKind)
    return entries.map(entry => ({ kind: entry.kind, path: posix.join(start, entry.relativePath), name: posix.basename(entry.relativePath) }))
  }

  async searchFiles(workspace: LinuxWorkspace, root: string, start: string, query: LinuxFileSearch, signal?: AbortSignal) {
    if (!posix.isAbsolute(root) || posix.resolve(start) !== start || !(root === start || start.startsWith(root === '/' ? '/' : `${root}/`)) || isPrivateLinuxPath(workspace, start))
      throw new Error('DIRECTORY_NOT_AUTHORIZED')
    const { runtime, connection } = await this.connect(workspace)
    const result = await searchLinuxFiles(runtime, bootstrap, root, start, query, AbortSignal.any([connection.controller.signal, ...(signal ? [signal] : [])]))
    if (query.kind === 'find')
      result.entries = result.entries.filter(name => !isPrivateLinuxPath(workspace, posix.join(start, name)))
    return result
  }

  async dispose() {
    this.#closing.abort()
    const stops = Array.from(this.#connections.values(), connection => this.close(connection))
    this.#connections.clear()
    await Promise.allSettled(stops)
  }

  private async close(connection: Connection, detach?: (engine: NativeFileEngine) => void) {
    connection.controller.abort()
    const engine = await connection.engine
    if (engine) {
      detach?.(engine)
      await engine.dispose()
    }
    await connection.pending
  }

  private async open(runtime: PreparedLinuxRuntime, workspace: LinuxWorkspace, lifetime: AbortSignal) {
    const owner = 'alias' in workspace
      ? await resolveSshFileOwner(runtime, this.#profileId, await this.#hosts.fileOwner(this.#profileId, workspace), bootstrap, lifetime)
      : this.#profileId
    lifetime.throwIfAborted()
    const engine = new NativeFileEngine(join(this.#buddyHome, 'file-operations'), undefined, {
      readyTimeoutMs: 120_000,
      spawn: () => spawnLinuxFileService(runtime, owner, bootstrap, lifetime, workspace),
      upload: linuxFileUpload(runtime, workspace, owner, bootstrap, lifetime),
      readBytes: (root, path, maxBytes, signal, metadata) => readLinuxFileBytes(runtime, bootstrap, root, path, maxBytes, signal ? AbortSignal.any([signal, lifetime]) : lifetime, metadata),
    })
    try {
      await engine.ready()
      return engine
    }
    catch (error) {
      await engine.dispose().catch(() => {})
      throw error
    }
  }
}
