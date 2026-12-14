import type { PreparedWslRuntime } from '../../../platform/wsl/workspaceRuntime'
import type { WslWorkspace } from '../../../shared/spaces/wslWorkspace'
import { join, posix } from 'node:path'
import buddyVersion from '../../../buddy.version.json'
import bootstrap from '../../../platform/wsl/workspace-runtime.sh?raw'
import { prepareReleasedWslRuntime, readWslFileBytes, searchWslDirectory, spawnWslFileService } from '../../../platform/wsl/workspaceRuntime'
import { NativeFileEngine } from '../files/NativeFileEngine'

export class WslWorkspaceRuntime {
  readonly #runtimes = new Map<string, Promise<PreparedWslRuntime>>()
  readonly #engines = new Map<PreparedWslRuntime, Promise<NativeFileEngine>>()
  readonly #closing = new AbortController()
  readonly #buddyHome: string
  readonly #profileId: string

  constructor(buddyHome: string, profileId: string) {
    this.#buddyHome = buddyHome
    this.#profileId = profileId
  }

  prepare(workspace: WslWorkspace): Promise<PreparedWslRuntime> {
    this.#closing.signal.throwIfAborted()
    const key = JSON.stringify([workspace.distributionId, workspace.uid, workspace.user, workspace.home])
    const current = this.#runtimes.get(key)
    if (current)
      return current
    const pending = prepareReleasedWslRuntime({
      workspace,
      bootstrap,
      version: buddyVersion.version,
      directory: join(this.#buddyHome, '..', 'cache', 'workspace-runtime'),
      signal: this.#closing.signal,
    }).catch((error: unknown) => {
      this.#runtimes.delete(key)
      throw error
    })
    this.#runtimes.set(key, pending)
    return pending
  }

  async files(workspace: WslWorkspace): Promise<NativeFileEngine> {
    const runtime = await this.prepare(workspace)
    this.#closing.signal.throwIfAborted()
    const current = this.#engines.get(runtime)
    if (current)
      return current
    const pending = this.open(runtime).catch((error: unknown) => {
      this.#engines.delete(runtime)
      throw error
    })
    this.#engines.set(runtime, pending)
    return pending
  }

  async search(workspace: WslWorkspace, root: string, start: string, term: string, deep: boolean) {
    const runtime = await this.prepare(workspace)
    const entries = await searchWslDirectory(runtime, bootstrap, root, start, term, deep)
    return entries.map(entry => ({ kind: entry.kind, path: posix.join(start, entry.relativePath), name: posix.basename(entry.relativePath) }))
  }

  async dispose() {
    this.#closing.abort()
    const closing = [...this.#engines.values()].map(async engine => (await engine).dispose())
    await Promise.allSettled([...this.#runtimes.values(), ...closing])
    this.#engines.clear()
    this.#runtimes.clear()
  }

  private async open(runtime: PreparedWslRuntime) {
    const engine = new NativeFileEngine(join(this.#buddyHome, 'file-operations'), undefined, {
      readyTimeoutMs: 120_000,
      spawn: () => spawnWslFileService(runtime, this.#profileId, bootstrap, this.#closing.signal),
      readBytes: (root, path, maxBytes, signal) => readWslFileBytes(runtime, bootstrap, root, path, maxBytes, signal),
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
