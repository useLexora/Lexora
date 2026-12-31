import type { BrowserScreenshotRef } from '../../../shared/browser'
import type { BrowserFrameMap } from './BrowserFrameRegistry'
import type { SemanticBrowserTarget } from './browserObservationProjection'
import type { BrowserSemanticSnapshot } from './browserSemanticSnapshot'
import { BrowserHostError } from './BrowserHostError'

interface BrowserObservationEntry {
  documentRevision: number
  mainFrameId?: string
  frames: BrowserFrameMap
  complete: boolean
  containsSensitiveInputs: boolean
  screenshot?: { bytes: Uint8Array, ref: BrowserScreenshotRef }
  targets: ReadonlyMap<string, SemanticBrowserTarget>
}

interface StoredObservation extends BrowserObservationEntry {
  expiresAt: number
}

interface Options {
  now: () => number
  ttlMs: number
  maxObservations?: number
}

const MAX_SCREENSHOT_CACHE_BYTES = 32 * 1_024 * 1_024

export class BrowserObservationStore {
  readonly #observations = new Map<string, StoredObservation>()
  readonly #options: Options
  #expiryTimer: ReturnType<typeof setTimeout> | null = null
  #semantic?: { snapshot: BrowserSemanticSnapshot, expiresAt: number }
  #lastRef = 0
  #disposed = false

  constructor(options: Options) {
    this.#options = options
  }

  get(id: string): StoredObservation | undefined {
    this.#prune()
    return this.#observations.get(id)
  }

  nextRef(): string {
    return `e${++this.#lastRef}`
  }

  latestSemantic(): BrowserSemanticSnapshot | undefined {
    this.#prune()
    return this.#semantic?.snapshot
  }

  store(id: string, { semantic, ...observation }: BrowserObservationEntry & { semantic?: BrowserSemanticSnapshot }): void {
    if (this.#disposed)
      throw new BrowserHostError('BROWSER_PAGE_FAILED', 'Browser observation store is disposed')
    this.#prune()
    const expiresAt = this.#options.now() + this.#options.ttlMs
    if (semantic)
      this.#semantic = { snapshot: semantic, expiresAt }
    this.#observations.delete(id)
    this.#observations.set(id, { ...observation, expiresAt })
    let bytes = [...this.#observations.values()].reduce((total, entry) => total + (entry.screenshot?.bytes.byteLength ?? 0), 0)
    while (this.#observations.size > (this.#options.maxObservations ?? 8) || bytes > MAX_SCREENSHOT_CACHE_BYTES) {
      const oldest = this.#observations.keys().next().value
      if (oldest === undefined)
        break
      bytes -= this.#observations.get(oldest)?.screenshot?.bytes.byteLength ?? 0
      this.#observations.delete(oldest)
    }
    this.#scheduleExpiry()
  }

  invalidateChildFrames(): void {
    this.#prune()
    this.#semantic = undefined
    for (const [id, entry] of this.#observations) {
      if (!entry.mainFrameId)
        continue
      const retained = new Map<string, SemanticBrowserTarget>()
      for (const [ref, target] of entry.targets) {
        if (target.frameId === entry.mainFrameId)
          retained.set(ref, target)
      }
      const main = entry.frames.get(entry.mainFrameId)
      this.#observations.set(id, {
        ...entry,
        complete: false,
        containsSensitiveInputs: true,
        frames: main ? new Map([[main.id, main]]) : new Map(),
        screenshot: undefined,
        targets: retained,
      })
    }
  }

  clear(preserveSemantic = false): void {
    if (!preserveSemantic)
      this.#semantic = undefined
    this.#observations.clear()
    this.#scheduleExpiry()
  }

  dispose(): void {
    this.#disposed = true
    this.clear()
  }

  #prune(): void {
    const now = this.#options.now()
    if (this.#semantic && this.#semantic.expiresAt <= now)
      this.#semantic = undefined
    for (const [id, observation] of this.#observations) {
      if (observation.expiresAt <= now)
        this.#observations.delete(id)
    }
  }

  #scheduleExpiry(): void {
    if (this.#expiryTimer)
      clearTimeout(this.#expiryTimer)
    this.#expiryTimer = null
    if (!this.#observations.size && !this.#semantic)
      return
    const expiresAt = Math.min(this.#semantic?.expiresAt ?? Infinity, ...[...this.#observations.values()].map(observation => observation.expiresAt))
    this.#expiryTimer = setTimeout(() => {
      this.#expiryTimer = null
      this.#prune()
      this.#scheduleExpiry()
    }, Math.max(1, expiresAt - this.#options.now()))
    this.#expiryTimer.unref()
  }
}
