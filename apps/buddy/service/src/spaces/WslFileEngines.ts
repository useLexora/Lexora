import type { PreparedWslRuntime } from '../../../platform/wsl/workspaceRuntime'
import type { WslWorkspace } from '../../../shared/spaces/wslWorkspace'
import { join, posix } from 'node:path'
import buddyVersion from '../../../buddy.version.json'
import bootstrap from '../../../platform/wsl/workspace-runtime.sh?raw'
import { prepareReleasedWslRuntime, readWslFileBytes, searchWslDirectory, spawnWslFileService } from '../../../platform/wsl/workspaceRuntime'
import { NativeFileEngine } from '../files/NativeFileEngine'

interface WslFileConnection {
  engine: NativeFileEngine
  runtime: PreparedWslRuntime
}

export class WslFileEngines {
  readonly #engines = new Map<string, Promise<WslFileConnection>>()
  readonly #closing = new AbortController()

  readonly #buddyHome: string
  readonly #profileId: string
  constructor(buddyHome: string, profileId: string) {
    this.#buddyHome = buddyHome
    this.#profileId = profileId
  }

  get(workspace: WslWorkspace): Promise<WslFileConnection> {
    this.#closing.signal.throwIfAborted()
    const key = JSON.stringify([workspace.distributionId, workspace.uid])
    const current = this.#engines.get(key)
    if (current)
      return current
    const pending = this.open(workspace).catch((error: unknown) => {
      this.#engines.delete(key)
      throw error
    })
    this.#engines.set(key, pending)
    return pending
  }

  async search(workspace: WslWorkspace, root: string, start: string, term: string, deep: boolean) {
    const { runtime } = await this.get(workspace)
    const entries = await searchWslDirectory(runtime, bootstrap, root, start, term, deep)
    return entries.map(entry => ({ kind: entry.kind, path: posix.join(start, entry.relativePath), name: posix.basename(entry.relativePath) }))
  }

  async dispose() {
    this.#closing.abort()
    await Promise.allSettled([...this.#engines.values()].map(async engine => (await engine).engine.dispose()))
    this.#engines.clear()
  }

  private async open(workspace: WslWorkspace) {
    const runtime = await prepareReleasedWslRuntime({ workspace, bootstrap, version: buddyVersion.version, directory: join(this.#buddyHome, '..', 'cache', 'workspace-runtime'), signal: this.#closing.signal })
    const engine = new NativeFileEngine(join(this.#buddyHome, 'file-operations'), undefined, {
      readyTimeoutMs: 120_000,
      spawn: () => spawnWslFileService(runtime, this.#profileId, bootstrap, this.#closing.signal),
      readBytes: (root, path, maxBytes, signal) => readWslFileBytes(runtime, bootstrap, root, path, maxBytes, signal),
    })
    try {
      await engine.ready()
      return { engine, runtime }
    }
    catch (error) {
      await engine.dispose().catch(() => {})
      throw error
    }
  }
}
