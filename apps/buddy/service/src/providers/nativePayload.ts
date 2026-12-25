import type { Api, Model, StreamOptions } from '../agent/contracts/ai'
import { getModelImageLimits, getModelRequestBytesLimit } from './modelInputBudget'

type Hook = NonNullable<StreamOptions['onPayload']>
type Guard = (model: Model<Api>) => boolean

// Never bypass an unknown hook. Only the exact wrappers installed by Buddy
// can opt in, after checking live extension state and pending attachments.
const standardPayload = new WeakMap<Hook, Guard>()
const budgetOnly = new WeakMap<Hook, Guard>()

export function markStandardPayload(hook: Hook, guard: Guard) {
  standardPayload.set(hook, guard)
}

export function markBudgetCheck(hook: Hook, previous?: Hook) {
  const guard = previous && standardPayload.get(previous)
  if (guard)
    budgetOnly.set(hook, guard)
}

// The session wrapper may be used without the document/budget wrapper.
// Its guard is live: a newly registered extension must still see the body.
export function isUnchangedPayload(model: Model<Api>, options: StreamOptions): boolean {
  return !options.fetch && !!options.onPayload && standardPayload.get(options.onPayload)?.(model) === true
}

export function requestLimits(model: Model<Api>, options: StreamOptions) {
  if (options.fetch || !options.onPayload || !budgetOnly.get(options.onPayload)?.(model))
    return
  return { bytes: getModelRequestBytesLimit(model), ...getModelImageLimits(model) }
}
