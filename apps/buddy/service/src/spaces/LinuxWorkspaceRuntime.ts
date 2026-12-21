import type { LinuxFileSearch, PreparedLinuxRuntime } from '../../../platform/linuxWorkspace/workspaceRuntime'
import type { SshPasswordAccess } from '../../../platform/ssh/sshHosts'
import type { LinuxWorkspace, SshHostUpdate } from '../../../shared/spaces/linuxWorkspace'
import { join, posix } from 'node:path'
import process from 'node:process'
import buddyVersion from '../../../buddy.version.json'
import bootstrap from '../../../platform/linuxWorkspace/workspace-runtime.sh?raw'
import { isPrivateLinuxPath } from '../../../platform/linuxWorkspace/workspaceDirectories'
import { linuxFileUpload, prepareReleasedLinuxRuntime, readLinuxFileBytes, searchLinuxDirectory, searchLinuxFiles, spawnLinuxFileService } from '../../../platform/linuxWorkspace/workspaceRuntime'
import { SshHostStore } from '../../../platform/ssh/sshHosts'
import { linuxWorkspaceKey } from '../../../shared/spaces/linuxWorkspace'
import { NativeFileEngine } from '../files/NativeFileEngine'

export type { LinuxFileSearch }

interface Connection {
  workspace: LinuxWorkspace
  controller: AbortController
  ready: Promise<PreparedLinuxRuntime>
  engine?: Promise<NativeFileEngine>
}

export class LinuxWorkspaceRuntime {
  readonly #hosts: SshHostStore
  readonly #connections = new Map<string, Connection>()
  readonly #closing = new AbortController()
  readonly #buddyHome: string
  readonly #profileId: string
  readonly #developmentDirectory?: string

  constructor(buddyHome: string, profileId: string, developmentDirectory?: string, sshPasswords?: Omit<SshPasswordAccess, 'helper'>) {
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

  private async connect(workspace: LinuxWorkspace) {
    await this.authorize(workspace)
    const key = linuxWorkspaceKey(workspace)
    let connection = this.#connections.get(key)
    if (!connection) {
      const controller = new AbortController()
      const ready = prepareReleasedLinuxRuntime({
        workspace,
        bootstrap,
        version: buddyVersion.version,
        directory: join(this.#buddyHome, '..', 'cache', 'workspace-runtime'),
        developmentDirectory: this.#developmentDirectory,
        signal: controller.signal,
      }).catch((error: unknown) => {
        if (this.#connections.get(key)?.controller === controller)
          this.#connections.delete(key)
        throw error
      })
      connection = { workspace, controller, ready }
      this.#connections.set(key, connection)
    }
    const runtime = await connection.ready
    await this.authorize(workspace)
    connection.controller.signal.throwIfAborted()
    return { connection, runtime }
  }

  async prepare(workspace: LinuxWorkspace): Promise<PreparedLinuxRuntime & { connectionSignal?: AbortSignal }> {
    const { runtime, connection } = await this.connect(workspace)
    return { ...runtime, connectionSignal: connection.controller.signal }
  }

  async files(workspace: LinuxWorkspace): Promise<NativeFileEngine> {
    const { connection, runtime } = await this.connect(workspace)
    const { signal } = connection.controller
    signal.throwIfAborted()
    connection.engine ??= this.open(runtime, workspace, signal).catch((error: unknown) => {
      connection.engine = undefined
      throw error
    })
    const engine = await connection.engine
    await this.authorize(workspace)
    signal.throwIfAborted()
    return engine
  }

  async search(workspace: LinuxWorkspace, root: string, start: string, term: string, deep: boolean) {
    const { runtime, connection } = await this.connect(workspace)
    const entries = await searchLinuxDirectory(runtime, bootstrap, root, start, term, deep, connection.controller.signal)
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
    await connection.ready
  }

  private async open(runtime: PreparedLinuxRuntime, workspace: LinuxWorkspace, lifetime: AbortSignal) {
    const engine = new NativeFileEngine(join(this.#buddyHome, 'file-operations'), undefined, {
      readyTimeoutMs: 120_000,
      spawn: () => spawnLinuxFileService(runtime, this.#profileId, bootstrap, lifetime),
      upload: linuxFileUpload(runtime, workspace, this.#profileId, bootstrap, lifetime),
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
