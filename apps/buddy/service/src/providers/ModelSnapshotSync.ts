import type { ProviderModelSnapshotStatus } from './ProviderModelSnapshotService'

const DAY = 24 * 60 * 60 * 1000
const RETRY_DELAY = 60 * 60 * 1000

export class ModelSnapshotSync {
  #started = false
  #enabled = false
  #lastSuccess = 0
  #timer?: NodeJS.Timeout
  #pending?: Promise<ProviderModelSnapshotStatus>

  readonly #run: () => Promise<ProviderModelSnapshotStatus>

  constructor(run: () => Promise<ProviderModelSnapshotStatus>) {
    this.#run = run
  }

  start(checkedAt: string | null) {
    if (this.#started)
      return
    this.#started = true
    if (checkedAt)
      this.#lastSuccess = Date.parse(checkedAt)
    this.#schedule()
  }

  setEnabled(enabled: boolean) {
    if (this.#enabled === enabled)
      return
    this.#enabled = enabled
    this.#schedule()
  }

  stop() {
    this.#started = false
    clearTimeout(this.#timer)
  }

  refresh() {
    if (this.#pending)
      return this.#pending
    clearTimeout(this.#timer)
    const pending = Promise.resolve().then(this.#run)
    this.#pending = pending
    void pending.then(status => this.#finish(status), () => this.#finish())
    return pending
  }

  #finish(status?: ProviderModelSnapshotStatus) {
    this.#pending = undefined
    const success = status?.errorCount === 0
    if (success)
      this.#lastSuccess = Date.now()
    this.#schedule(!success)
  }

  #schedule(retry = false) {
    clearTimeout(this.#timer)
    if (!this.#started || !this.#enabled || this.#pending)
      return
    const elapsed = Date.now() - this.#lastSuccess
    const delay = this.#lastSuccess && elapsed >= 0 ? Math.max(0, DAY - elapsed) : 0
    this.#timer = setTimeout(() => {
      void this.refresh()
    }, retry ? RETRY_DELAY : delay)
    this.#timer.unref()
  }
}
