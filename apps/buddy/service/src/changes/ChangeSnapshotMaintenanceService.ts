import { setImmediate as yieldTurn } from 'node:timers/promises'

export interface ChangeSnapshotMaintenanceOptions {
  isBusy?: () => boolean
}

export interface ChangeSnapshotPackOutcome {
  packed: boolean
  deferredFiles: number
  removedFiles: number
}

export interface ChangeSnapshotMaintenanceSummary {
  checked: number
  deferredFiles: number
  packed: number
  removedFiles: number
  failed: number
}

const BATCH_LIMIT = 8
const INITIAL_DELAY_MS = 2_000
const RETRY_DELAY_MS = 60_000

export class ChangeSnapshotMaintenanceService {
  readonly #list: (afterId: string, limit: number) => string[]
  readonly #pack: (changeSetId: string) => Promise<ChangeSnapshotPackOutcome>
  readonly #onFailure?: (error: unknown) => void
  readonly #pending = new Set<string>()
  readonly #retry = new Map<string, number>()
  #isBusy: () => boolean = () => false
  #timer: ReturnType<typeof setTimeout> | undefined
  #current: Promise<void> | undefined
  #stopped = true
  #cursor: string | null = null

  constructor(options: {
    list: (afterId: string, limit: number) => string[]
    pack: (changeSetId: string) => Promise<ChangeSnapshotPackOutcome>
    onFailure?: (error: unknown) => void
  }) {
    this.#list = options.list
    this.#pack = options.pack
    this.#onFailure = options.onFailure
  }

  start(options: ChangeSnapshotMaintenanceOptions = {}): void {
    if (!this.#stopped)
      return
    this.#stopped = false
    this.#cursor = ''
    this.#isBusy = options.isBusy ?? (() => false)
    this.#schedule(INITIAL_DELAY_MS)
  }

  wake(id: string): void {
    if (!this.#stopped) {
      this.#pending.add(id)
      this.#schedule(INITIAL_DELAY_MS)
    }
  }

  async stop(): Promise<void> {
    this.#stopped = true
    clearTimeout(this.#timer)
    this.#timer = undefined
    await this.#current
    this.#pending.clear()
    this.#retry.clear()
  }

  async drain(): Promise<ChangeSnapshotMaintenanceSummary> {
    const summary = { checked: 0, packed: 0, removedFiles: 0, deferredFiles: 0, failed: 0 }
    let cursor = ''
    while (true) {
      const candidates = this.#list(cursor, BATCH_LIMIT)
      if (!candidates.length)
        return summary
      for (const id of candidates) {
        cursor = id
        summary.checked++
        try {
          const outcome = await this.#pack(id)
          if (outcome.packed)
            summary.packed++
          summary.removedFiles += outcome.removedFiles
          summary.deferredFiles += outcome.deferredFiles
        }
        catch (error) {
          summary.failed++
          this.#onFailure?.(error)
        }
      }
    }
  }

  #schedule(delay: number): void {
    if (this.#stopped || this.#timer || this.#current)
      return
    this.#timer = setTimeout(() => {
      this.#timer = undefined
      let nextDelay = 50
      this.#current = this.#tick().then((delay) => {
        nextDelay = delay
      }, (error) => {
        this.#onFailure?.(error)
        nextDelay = RETRY_DELAY_MS
      }).finally(() => {
        this.#current = undefined
        if (this.#cursor !== null || this.#pending.size || this.#retry.size)
          this.#schedule(nextDelay)
      })
    }, delay)
    this.#timer.unref()
  }

  async #tick(): Promise<number> {
    if (this.#isBusy())
      return 5_000
    if (!this.#pending.size && this.#cursor !== null) {
      const batch = this.#list(this.#cursor, BATCH_LIMIT)
      this.#cursor = batch.length === BATCH_LIMIT ? batch.at(-1)! : null
      for (const id of batch) this.#pending.add(id)
    }
    if (!this.#pending.size) {
      const now = Date.now()
      for (const [id, due] of this.#retry) {
        if (due <= now)
          this.#pending.add(id)
      }
      if (!this.#pending.size)
        return RETRY_DELAY_MS
    }
    for (const id of [...this.#pending].slice(0, BATCH_LIMIT)) {
      if (this.#stopped || this.#isBusy())
        break
      this.#pending.delete(id)
      const retrying = this.#retry.delete(id)
      try {
        await this.#pack(id)
      }
      catch (error) {
        this.#onFailure?.(error)
        if (!retrying)
          this.#retry.set(id, Date.now() + RETRY_DELAY_MS)
      }
      await yieldTurn()
    }
    return 50
  }
}
