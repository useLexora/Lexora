import type { SandboxEnvironmentStatus, SandboxSetupResult } from '../../../shared/permissions/shellSandbox'
import type { registerSandboxHostRpc } from './registerSandboxHostRpc'
import { currentPlatform } from '../../../platform/currentPlatform'
import { isWindows } from '../../../shared/platform/identifiers'

type SandboxPeer = Pick<ReturnType<typeof registerSandboxHostRpc>, 'active' | 'prepare' | 'pause' | 'resume' | 'dispose'>
export type SandboxExitBlocker = 'maintenance' | 'cleanup'

// Leave time for the rest of Desktop shutdown within Core's host.stop deadline.
const sandboxDrainMs = 5_000

export class DesktopSandboxLifecycle {
  readonly #peers = new Set<SandboxPeer>()
  readonly #cleanup = new Set<Promise<void>>()
  readonly #report: (error: unknown) => void
  #check?: { pending: Promise<SandboxEnvironmentStatus>, controller: AbortController }
  #setup?: Promise<SandboxSetupResult>
  #paused = false
  #stopping = false

  constructor(report: (error: unknown) => void) {
    this.#report = report
  }

  get paused(): boolean { return this.#paused || this.#stopping }
  get maintaining(): boolean { return !!this.#setup }
  get active(): boolean { return Array.from(this.#peers).some(peer => peer.active) }

  bind(peer: SandboxPeer): () => void {
    this.#peers.add(peer)
    return () => this.#unbind(peer)
  }

  #unbind(peer: SandboxPeer): void {
    if (!this.#peers.delete(peer))
      return
    const cleanup = peer.dispose()
    this.#cleanup.add(cleanup)
    void cleanup.then(() => this.#cleanup.delete(cleanup), (error) => {
      if (!this.#stopping) {
        this.#cleanup.delete(cleanup)
        this.#report(error)
      }
    })
  }

  check(start: (signal: AbortSignal) => Promise<SandboxEnvironmentStatus>): Promise<SandboxEnvironmentStatus> {
    if (this.paused)
      return Promise.resolve('unavailable')
    if (this.#setup)
      return this.#setup.then(() => this.check(start))
    if (this.#check)
      return this.#check.pending
    const controller = new AbortController()
    const pending = start(controller.signal).finally(() => {
      this.#check = undefined
    })
    this.#check = { pending, controller }
    return pending
  }

  setup(start: () => Promise<SandboxSetupResult>): Promise<SandboxSetupResult> {
    if (this.paused)
      return Promise.resolve('busy')
    if (this.#setup)
      return this.#setup
    const run = (): Promise<SandboxSetupResult> => this.paused ? Promise.resolve('busy') : start()
    this.#setup = (this.#check ? this.#check.pending.then(run) : run()).then((result) => {
      if (result === 'ready' && !this.paused) {
        for (const peer of this.#peers)
          peer.prepare()
      }
      return result
    }).finally(() => { this.#setup = undefined })
    return this.#setup
  }

  async pauseForRestart(): Promise<SandboxExitBlocker | (() => void)> {
    if (this.#setup)
      return 'maintenance'
    if (this.paused)
      return 'cleanup'
    this.#paused = true
    const resume = () => {
      if (this.#stopping)
        return
      this.#paused = false
      for (const peer of this.#peers)
        peer.resume()
    }
    try {
      await this.#drain(Array.from(this.#peers, peer => peer.pause()))
      return this.#stopping ? 'cleanup' : resume
    }
    catch (error) {
      resume()
      this.#report(error)
      return 'cleanup'
    }
  }

  beginStop(): void {
    this.#stopping = true
  }

  waitForCleanup(): Promise<void> {
    for (const peer of this.#peers)
      this.#unbind(peer)
    return this.#drain([])
  }

  async #drain(work: Promise<void>[]): Promise<void> {
    const windows = isWindows(currentPlatform.id)
    if (windows)
      this.#check?.controller.abort()
    const pending = Promise.allSettled([...work, ...this.#cleanup, ...(windows ? [this.#check?.pending, this.#setup] : [])])
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const results = windows
        ? await Promise.race([pending, new Promise<undefined>((resolve) => {
            timer = setTimeout(resolve, sandboxDrainMs, undefined)
          })])
        : await pending
      if (!results) {
        const error = new Error('SANDBOX_CLEANUP_TIMEOUT')
        if (!this.#stopping)
          throw error
        this.#report(error)
        return
      }
      const failures = results.filter(result => result.status === 'rejected').map(result => result.reason)
      if (failures.length)
        throw new AggregateError(failures, 'SANDBOX_CLEANUP_FAILED')
    }
    finally { clearTimeout(timer) }
  }
}
