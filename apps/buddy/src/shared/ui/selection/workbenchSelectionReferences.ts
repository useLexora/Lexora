import type { BuddyMessageQuote, BuddyResourceQuote, BuddySelectionQuote, BuddyTextQuote, BuddyUserContentV1 } from '@buddy-shared/conversation/buddyUserContent'
import type { InjectionKey } from 'vue'
import { appendBuddyMessageQuote, appendBuddyResourceQuote, buddyMessageQuoteSchema, buddyResourceQuoteSchema, isBuddyMessageQuote } from '@buddy-shared/conversation/buddyUserContent'
import { inject, nextTick, shallowReactive, shallowRef, watch } from 'vue'

export interface SelectionReferenceTarget {
  id: string
  identity: string
  scope: string
  label: string
  pane?: { index: number, title: string }
  read: () => BuddyUserContentV1
  write: (content: BuddyUserContentV1) => void
}
export interface SelectionReferenceSource { identity: string, owner: string | null }
export interface SelectionReferenceRequest<T extends BuddySelectionQuote = BuddySelectionQuote> {
  viewId: string
  sourceIdentity: string
  quote: T
  targets: readonly Pick<SelectionReferenceTarget, 'id' | 'identity' | 'label' | 'pane'>[]
  defaultId: string | null
  isSplit: boolean
}
export type SelectionReferenceResult = 'added' | 'duplicate' | 'limit' | 'unavailable'

export type SelectionReferenceNavigate = (action: () => Promise<boolean>, current: () => boolean) => Promise<boolean>

export interface SelectionReferenceLocateRequest {
  signal: AbortSignal
  current: () => boolean
  navigate: SelectionReferenceNavigate
  reveal: (id: string, quote: BuddyTextQuote, current?: () => boolean) => Promise<boolean>
  revealMessage: (id: string, quote: BuddyMessageQuote, current?: () => boolean) => Promise<boolean>
}
export type SelectionReferenceLocateHandler = (request: SelectionReferenceLocateRequest) => Promise<boolean>
export interface SelectionReferenceProvider {
  captureSource?: (viewId: string) => SelectionReferenceSource | null
  resolveLocate?: (quote: BuddyResourceQuote) => SelectionReferenceLocateHandler | null
  resolveMessageLocate?: (quote: BuddyMessageQuote) => SelectionReferenceLocateHandler | null
}

interface ProviderRegistration {
  owner: string
  generation: number
  provider: SelectionReferenceProvider
}
type RevealHandler = (quote: BuddyTextQuote, current: () => boolean) => Promise<boolean>
type MessageRevealHandler = (quote: BuddyMessageQuote, current: () => boolean) => Promise<boolean>

export function getDirectSelectionReferenceTarget(request: Pick<SelectionReferenceRequest, 'targets' | 'defaultId' | 'isSplit'>) {
  const target = request.targets[0]
  return !request.isSplit && request.targets.length === 1 && target?.id === request.defaultId ? target : undefined
}

export class WorkbenchSelectionReferences {
  readonly #providers = shallowReactive(new Map<string, ProviderRegistration>())
  readonly #reveals = shallowReactive(new Map<string, { reveal: RevealHandler }>())
  readonly #messageReveals = shallowReactive(new Map<string, { reveal: MessageRevealHandler }>())
  readonly #operation = shallowRef(0)
  #generation = 0
  #disposed = false
  #pending: { registration: ProviderRegistration, cancel: () => void } | null = null

  constructor(readonly options: {
    targets: () => readonly SelectionReferenceTarget[]
    isSplit?: () => boolean
    available?: () => boolean
    captureLocateScope?: () => (() => boolean)
  }) {}

  targets(): readonly SelectionReferenceTarget[] {
    return this.#available() ? [...new Map(this.options.targets().map(target => [target.identity, target])).values()] : []
  }

  registerProvider(owner: string, provider: SelectionReferenceProvider): () => void {
    if (this.#disposed)
      return () => {}
    const registration = { owner, provider, generation: ++this.#generation }
    if (this.#pending?.registration === this.#providers.get(owner))
      this.#pending?.cancel()
    this.#providers.delete(owner)
    this.#providers.set(owner, registration)
    return () => {
      if (this.#providers.get(owner) !== registration)
        return
      this.#providers.delete(owner)
      if (this.#pending?.registration === registration)
        this.#pending.cancel()
    }
  }

  registerReveal(id: string, reveal: RevealHandler): () => void {
    if (this.#disposed)
      return () => {}
    const registration = { reveal }
    this.#reveals.set(id, registration)
    return () => {
      if (this.#reveals.get(id) === registration)
        this.#reveals.delete(id)
    }
  }

  async reveal(id: string, quote: BuddyTextQuote, current: () => boolean): Promise<boolean> {
    await nextTick()
    const registration = this.#reveals.get(id)
    const active = () => !this.#disposed && current() && this.#reveals.get(id) === registration
    if (!registration || !active())
      return false
    return await registration.reveal(quote, active) && active()
  }

  registerMessageReveal(id: string, reveal: MessageRevealHandler): () => void {
    if (this.#disposed)
      return () => {}
    const registration = { reveal }
    this.#messageReveals.set(id, registration)
    return () => {
      if (this.#messageReveals.get(id) === registration)
        this.#messageReveals.delete(id)
    }
  }

  async revealMessage(id: string, quote: BuddyMessageQuote, current: () => boolean): Promise<boolean> {
    await nextTick()
    const registration = this.#messageReveals.get(id)
    const active = () => !this.#disposed && current() && this.#messageReveals.get(id) === registration
    if (!registration || !active())
      return false
    return await registration.reveal(quote, active) && active()
  }

  captureSource(viewId: string): SelectionReferenceSource | null {
    if (!this.#available())
      return null
    for (const registration of [...this.#providers.values()].reverse()) {
      const source = registration.provider.captureSource?.(viewId)
      if (source) {
        return {
          identity: JSON.stringify([registration.owner, registration.generation, source.identity]),
          owner: source.owner,
        }
      }
    }
    return null
  }

  capture<T extends BuddySelectionQuote>(viewId: string, quote: T): SelectionReferenceRequest<T> | null {
    const scope = this.captureScope(viewId)
    const parsed = isBuddyMessageQuote(quote) ? buddyMessageQuoteSchema.safeParse(quote) : buddyResourceQuoteSchema.safeParse(quote)
    return scope && parsed.success ? { ...scope, quote: parsed.data as T } : null
  }

  captureScope(viewId: string): Omit<SelectionReferenceRequest, 'quote'> | null {
    const source = this.captureSource(viewId)
    if (!source)
      return null
    const targets = this.targets()
    const preferred = source.owner ? targets.find(target => target.scope === source.owner) : targets.length === 1 ? targets[0] : undefined
    return {
      viewId,
      sourceIdentity: source.identity,
      targets: targets.map(({ id, identity, label, pane }) => ({ id, identity, label, pane })),
      defaultId: preferred?.id ?? null,
      isSplit: this.options.isSplit?.() ?? targets.length > 1,
    }
  }

  canAdd(request: SelectionReferenceRequest, targetId: string): boolean {
    const captured = request.targets.find(target => target.id === targetId)
    const target = this.targets().find(target => target.id === targetId)
    return Boolean(this.isSourceCurrent(request) && captured && target && captured.identity === target.identity)
  }

  add(request: SelectionReferenceRequest, targetId: string): SelectionReferenceResult {
    const captured = request.targets.find(target => target.id === targetId)
    const target = this.targets().find(target => target.id === targetId)
    if (!this.isSourceCurrent(request) || !captured || !target || captured.identity !== target.identity)
      return 'unavailable'
    const appended = isBuddyMessageQuote(request.quote)
      ? appendBuddyMessageQuote(target.read(), request.quote)
      : appendBuddyResourceQuote(target.read(), request.quote)
    if (appended.result === 'added')
      target.write(appended.content)
    return appended.result
  }

  isSourceCurrent(request: SelectionReferenceRequest): boolean {
    return this.captureSource(request.viewId)?.identity === request.sourceIdentity
  }

  async locate(quote: BuddyResourceQuote): Promise<boolean> {
    return this.#runLocate(provider => provider.resolveLocate?.(quote) ?? null)
  }

  async locateMessage(quote: BuddyMessageQuote): Promise<boolean> {
    return this.#runLocate(provider => provider.resolveMessageLocate?.(quote) ?? null)
  }

  async #runLocate(resolve: (provider: SelectionReferenceProvider) => SelectionReferenceLocateHandler | null): Promise<boolean> {
    const operation = ++this.#operation.value
    this.#pending?.cancel()
    this.#pending = null
    if (!this.#available())
      return false
    try {
      const scopeCurrent = this.options.captureLocateScope?.() ?? (() => true)
      for (const registration of [...this.#providers.values()].reverse()) {
        const handler = resolve(registration.provider)
        if (handler)
          return await this.#locate(registration, handler, operation, scopeCurrent)
      }
      return false
    }
    catch { return false }
  }

  async #locate(registration: ProviderRegistration, handler: SelectionReferenceLocateHandler, operation: number, scopeCurrent: () => boolean): Promise<boolean> {
    const active = shallowRef(true)
    const abort = new AbortController()
    const cancelled = Promise.withResolvers<boolean>()
    const pending = {
      registration,
      cancel: () => {
        if (!active.value)
          return
        abort.abort()
        active.value = false
        cancelled.resolve(false)
      },
    }
    this.#pending = pending
    const timer = setTimeout(pending.cancel, 10_000)
    const navigating = shallowRef<(() => boolean)>()
    const current = () => active.value && this.#available() && this.#operation.value === operation
      && this.#providers.get(registration.owner) === registration && (navigating.value ? navigating.value() : scopeCurrent())
    const stop = watch(current, valid => !valid && pending.cancel(), { flush: 'sync' })
    try {
      if (!current())
        return false
      const result = handler({
        signal: abort.signal,
        current,
        navigate: async (action, expected) => {
          if (!current() || navigating.value)
            return false
          navigating.value = expected
          try {
            if (!await action() || !current())
              return false
            scopeCurrent = this.options.captureLocateScope?.() ?? (() => true)
            return true
          }
          finally { navigating.value = undefined }
        },
        reveal: (id, quote, sourceCurrent) => this.reveal(id, quote, () => current() && (sourceCurrent?.() ?? true)),
        revealMessage: (id, quote, sourceCurrent) => this.revealMessage(id, quote, () => current() && (sourceCurrent?.() ?? true)),
      })
      return await Promise.race([result.then(value => value && current()), cancelled.promise])
    }
    finally {
      stop()
      abort.abort()
      active.value = false
      clearTimeout(timer)
      if (this.#pending === pending)
        this.#pending = null
    }
  }

  #available(): boolean {
    return !this.#disposed && (this.options.available?.() ?? true)
  }

  dispose(): void {
    this.#disposed = true
    this.#operation.value++
    this.#pending?.cancel()
    this.#pending = null
    this.#providers.clear()
    this.#reveals.clear()
    this.#messageReveals.clear()
  }
}
export const workbenchSelectionReferencesKey: InjectionKey<WorkbenchSelectionReferences> = Symbol('workbench-selection-references')
export function useSelectionReferences(): WorkbenchSelectionReferences | null {
  return inject(workbenchSelectionReferencesKey, null)
}
