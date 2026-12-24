import type { WebRequestBudget } from '../../../shared/network/webProtocol'
import type { BuddyDataPaths } from '../storage/BuddyDataPaths'
import type { WebAttempt, WebCapabilityChange, WebFailure, WebOperationObserver } from './WebCapabilityEvents'
import type { FetchInput, FetchResult } from './WebDocumentOperation'
import type { WebHostClient } from './WebHostClient'
import type { SearchInput, SearchResult, WebSearchOptions } from './WebSearchOperation'
import { randomUUID } from 'node:crypto'
import { Emitter } from '../../../shared/events/Emitter'
import { copyEventSnapshot } from '../../../shared/events/eventSnapshot'
import { webError } from '../../../shared/network/webProtocol'
import { throwIfNetworkAuthorizationFailed } from '../network/networkAuthorizationContext'
import { WebContentCache } from './WebContentCache'
import { WebDocumentOperation } from './WebDocumentOperation'
import { WebSearchOperation } from './WebSearchOperation'

export interface WebCapabilityOptions extends WebSearchOptions {
  host: Pick<WebHostClient, 'get' | 'providerFetch' | 'render' | 'authorize'>
  paths: BuddyDataPaths
}

export class WebCapabilityService {
  readonly #changes = new Emitter<WebCapabilityChange>(() => console.error('WEB_OBSERVER_FAILED'))
  readonly onDidChange = this.#changes.event
  readonly #pending = new Map<string, { kind: 'search' | 'fetch', promise: Promise<unknown> }>()
  #revision = 0
  #disposing: Promise<void> | undefined
  readonly #options: WebCapabilityOptions
  readonly #shutdown = new AbortController()
  readonly #cache: WebContentCache

  constructor(options: WebCapabilityOptions) {
    this.#options = options
    this.#cache = new WebContentCache(options.paths)
  }

  get snapshot() { return copyEventSnapshot({ revision: this.#revision, stopping: this.#shutdown.signal.aborted, active: [...this.#pending].map(([operationId, entry]) => ({ operationId, kind: entry.kind })) }) }

  async search(input: SearchInput): Promise<SearchResult> {
    const operation = new WebSearchOperation(this.#options, input)
    const result = await this.#run('search', input.signal, (...args) => operation.execute(...args))
    return operation.result(result)
  }

  async fetch(input: FetchInput): Promise<FetchResult> {
    const operation = new WebDocumentOperation(this.#options, this.#cache, input)
    const result = await this.#run('fetch', input.signal, (...args) => operation.execute(...args))
    return operation.result(result)
  }

  dispose(): Promise<void> {
    if (this.#disposing)
      return this.#disposing
    this.#disposing = Promise.resolve().then(async () => {
      await Promise.allSettled([...this.#pending.values()].map(entry => entry.promise))
      await this.#cache.dispose()
      this.#changes.dispose()
    })
    this.#shutdown.abort()
    return this.#disposing
  }

  #run<T>(kind: 'search' | 'fetch', parent: AbortSignal | undefined, operation: (signal: AbortSignal, attempts: WebAttempt[], publish: WebOperationObserver, budget: Omit<WebRequestBudget, 'executionMs'>) => Promise<T>): Promise<T | WebFailure> {
    const attempts: WebAttempt[] = []
    if (this.#shutdown.signal.aborted || parent?.aborted)
      return Promise.resolve({ ok: false, provider: null, code: 'WEB_CANCELLED', attempts })
    if (this.#pending.size >= 64)
      return Promise.resolve({ ok: false, provider: null, code: 'WEB_BUSY', attempts })
    const operationId = randomUUID()
    const deadline = Date.now() + 120_000
    const publish: WebOperationObserver = fact => this.#changes.fire(copyEventSnapshot({ ...fact, kind, operationId, revision: ++this.#revision }))
    const signal = AbortSignal.any([this.#shutdown.signal, AbortSignal.timeout(120_000), ...(parent ? [parent] : [])])
    const accepted = Promise.resolve().then(async (): Promise<T | WebFailure> => {
      let outcome: 'completed' | 'failed' = 'completed'
      const started = performance.now()
      publish({ phase: 'started' })
      try {
        signal.throwIfAborted()
        return await operation(signal, attempts, publish, { operationId, deadline })
      }
      catch (error) {
        outcome = 'failed'
        throwIfNetworkAuthorizationFailed(error)
        return { ok: false, provider: attempts.at(-1)?.provider ?? null, code: webError(error, signal).code, attempts }
      }
      finally {
        this.#pending.delete(operationId)
        publish({ phase: 'settled', outcome, cancelled: signal.aborted, durationMs: Math.round(performance.now() - started) })
      }
    })
    this.#pending.set(operationId, { kind, promise: accepted })
    return accepted
  }
}
