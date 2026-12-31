import type { BuddyResourceQuote } from '@buddy-shared/conversation/buddyUserContent'
import type { BuddyComposerDraft } from '@buddy-shared/conversation/composerDraft'
import type { ReadonlyJsonObject, ReadonlyJsonValue } from '@buddy-shared/workbench/workbenchState'
import { isBuddyViewQuote } from '@buddy-shared/conversation/buddyUserContent'

type DraftValue = Pick<BuddyComposerDraft, 'content' | 'executionConfig' | 'modelSelection' | 'participants'>

// Product storage orders object keys. Only view references contain opaque JSON without a fixed schema order.
function orderedReference(value: ReadonlyJsonValue): ReadonlyJsonValue {
  if (value === null || typeof value !== 'object')
    return value
  if (Array.isArray(value))
    return value.map(orderedReference)
  const fields = value as ReadonlyJsonObject
  return Object.fromEntries(Object.keys(fields).sort().map(key => [key, orderedReference(fields[key]!)]))
}

function comparableQuote(quote: BuddyResourceQuote): BuddyResourceQuote {
  if (!isBuddyViewQuote(quote))
    return quote
  return {
    ...quote,
    source: { ...quote.source, target: orderedReference(quote.source.target) },
    locator: quote.locator && { ...quote.locator, data: orderedReference(quote.locator.data) },
  }
}

export function createDraftValueFingerprint(value: DraftValue): string {
  const { content, modelSelection: selection } = value
  return JSON.stringify({
    content: content.resourceQuotes?.some(isBuddyViewQuote)
      ? { ...content, resourceQuotes: content.resourceQuotes.map(comparableQuote) }
      : content,
    participants: value.participants ?? null,
    executionConfig: {
      approvalPolicy: value.executionConfig.approvalPolicy,
      executionProfile: value.executionConfig.executionProfile,
    },
    modelSelection: selection
      ? {
          modelId: selection.modelId,
          providerId: selection.providerId,
          reasoning: selection.reasoning,
          serviceTier: selection.serviceTier,
        }
      : null,
  })
}
