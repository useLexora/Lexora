import type { AssistantMessage } from '@earendil-works/pi-ai'
import type {
  CacheWarmingStatus,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent'
import process from 'node:process'
import { loadBinding } from './binding'
import { nativeTurn } from './turn'

type Stream = Parameters<ModelRuntime['streamSimple']>
type Decision = NonNullable<CacheWarmingStatus['decision']>

interface WarmRequest {
  model: Stream[0]
  context: Stream[1]
  options: NonNullable<Stream[2]>
}

interface Policy {
  window: (ageMs: number) => { delayMs: number, marginMs: number } | null
  estimate: (tokens: number) =>
    (Pick<Decision, 'warmCost' | 'missCost' | 'expectedSavings'> & { profitable: boolean }) | null
}

export interface WarmingBinding {
  NativeCachePolicy: new (metadata: string, reasoning: string, retention: string, subscription: boolean) => Policy
}

interface Replay extends WarmRequest {
  policy: Policy
  current: () => boolean
  controller: AbortController
  started: number
  due: number
  deadline: number
  timer?: ReturnType<typeof setTimeout>
  tokens?: number
  cancel: () => void
}

function tokens(message: AssistantMessage) {
  const usage = message.usage
  return usage.input + usage.cacheRead + usage.cacheWrite
}

function ignoreMessage(_message: AssistantMessage) {}

// Rust owns replay eligibility, provider pricing, expiration and dispatch
// margins. Timers stay on the session loop so shutdown cancels them together
// with any tool wait and prevents late usage from crossing a run boundary.
export class NativeCacheWarmer {
  readonly #models: Pick<ModelRuntime, 'streamSimple'>
  readonly #journal: Pick<SessionManager, 'appendUsage' | 'getBranch'>
  readonly #mode: SettingsManager['getCacheWarmingMode']
  readonly #publish: (entry: ReturnType<SessionManager['appendUsage']>) => void
  #active?: Replay
  #inactive: CacheWarmingStatus = { state: 'inactive', reason: 'waiting for first request' }

  constructor(
    models: Pick<ModelRuntime, 'streamSimple'>,
    journal: Pick<SessionManager, 'appendUsage' | 'getBranch'>,
    mode: SettingsManager['getCacheWarmingMode'],
    publish: (entry: ReturnType<SessionManager['appendUsage']>) => void,
  ) {
    this.#models = models
    this.#journal = journal
    this.#mode = mode
    this.#publish = publish
  }

  get status(): CacheWarmingStatus {
    if (this.#mode() !== 'streaming')
      return { state: 'inactive', reason: 'cache warming disabled' }
    const run = this.#active
    if (!run)
      return this.#inactive
    if (!run.current())
      return { state: 'inactive', reason: 'conversation context changed' }
    const decision = this.#estimate(run)
    if (!decision && run.timer)
      return { state: 'inactive', reason: 'cache economics unavailable' }
    return { state: run.timer ? 'scheduled' : 'refreshing', nextWarmAt: run.due, decision }
  }

  start(request: WarmRequest, current: () => boolean) {
    if (this.#active)
      this.cancel()
    const { model, options } = request
    if (this.#mode() !== 'streaming' || options.signal?.aborted)
      return ignoreMessage

    // Never serialize provider headers, credentials, or the prompt for a
    // scheduling decision. Only the authentication category affects replay.
    const { api, baseUrl, provider, promptCache, thinkingLevelMap, reasoning, compat, cost } = model
    const retention = options.cacheRetention
      ?? ((options.env?.PI_CACHE_RETENTION || process.env.PI_CACHE_RETENTION) === 'long' ? 'long' : 'short')
    const policy = new (loadBinding().NativeCachePolicy)(
      JSON.stringify({ api, baseUrl, provider, promptCache, thinkingLevelMap, reasoning, compat, cost }),
      options.reasoning ?? 'off',
      retention,
      !!options.apiKey && !options.apiKey.startsWith('sk-'),
    )
    const run: Replay = {
      ...request,
      policy,
      current,
      controller: new AbortController(),
      started: Date.now(),
      due: 0,
      deadline: 0,
      cancel: () => {
        if (this.#active === run)
          this.cancel()
      },
    }
    this.#active = run
    options.signal?.addEventListener('abort', run.cancel, { once: true })
    this.#schedule(run)
    return (message: AssistantMessage) => {
      if (this.#active !== run)
        return
      if (message.stopReason === 'error' || message.stopReason === 'aborted')
        this.cancel()
      else
        run.tokens = tokens(message)
    }
  }

  onModeChanged() {
    if (this.#mode() !== 'streaming')
      this.cancel()
  }

  cancel() {
    this.#stop('inactive')
  }

  #stop(reason: string, decision?: Decision) {
    const run = this.#active
    this.#active = undefined
    this.#inactive = { state: 'inactive', reason, decision }
    if (run) {
      clearTimeout(run.timer)
      run.options.signal?.removeEventListener('abort', run.cancel)
      run.controller.abort()
    }
  }

  #estimate(run: Replay): Decision | undefined {
    // A long-running real request can still be in flight at the first refresh.
    // Use the previous prompt's accounting until its successor is known.
    const prior = run.tokens === undefined
      ? this.#journal.getBranch().findLast(entry => entry.type === 'message' && entry.message.role === 'assistant')
      : undefined
    const count = run.tokens
      ?? (prior?.type === 'message' && prior.message.role === 'assistant' ? tokens(prior.message) : 0)
    const estimate = run.policy.estimate(count)
    if (!estimate)
      return
    const { profitable, ...prices } = estimate
    return {
      ...prices,
      phase: 'streaming',
      economicsAvailable: true,
      continuationProbability: 1,
      action: profitable ? 'warm' : 'stop',
    }
  }

  #schedule(run: Replay) {
    const now = Date.now()
    const window = run.policy.window(now - run.started)
    if (!window) {
      this.#stop(run.due ? 'one-hour safety limit reached' : 'cache lifetime unavailable')
      return
    }
    run.due = now + window.delayMs
    run.deadline = run.due + window.marginMs
    run.timer = setTimeout(() => {
      void this.#refresh(run).catch(run.cancel)
    }, window.delayMs)
    run.timer.unref?.()
  }

  #valid(run: Replay) {
    if (this.#active !== run)
      return false
    if (this.#mode() !== 'streaming' || !run.current()) {
      this.#stop('conversation context changed')
      return false
    }
    return true
  }

  async #refresh(run: Replay) {
    run.timer = undefined
    if (!this.#valid(run))
      return
    if (Date.now() > run.deadline)
      return this.#stop('cache refresh deadline missed')
    const decision = this.#estimate(run)
    if (!decision)
      return this.#stop('cache economics unavailable')
    if (decision.action !== 'warm')
      return this.#stop('expected savings below threshold', decision)

    const options = {
      ...run.options,
      signal: run.controller.signal,
      maxTokens: 1,
      maxRetries: 0,
      disableContinuation: true,
    }
    // Replaying a provider request must never capture the main turn's stream.
    Reflect.deleteProperty(options, nativeTurn)
    const message = await this.#models.streamSimple(run.model, run.context, options).result()
    if (!this.#valid(run))
      return
    if (message.stopReason !== 'error' && message.stopReason !== 'aborted') {
      const entry = this.#journal.appendUsage(
        'cache_warm',
        message.provider,
        message.responseModel ?? message.model,
        message.usage,
      )
      this.#publish(entry)
    }
    if (this.#active === run)
      this.#schedule(run)
  }
}
