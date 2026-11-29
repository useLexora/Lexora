import type { BuddyServiceTier, BuddyThinkingLevel } from '@buddy-shared/conversation/modelSelection'
import type { PinnedModelRef } from '@/modules/models'

export interface BuddyModelSelectionValue {
  providerId: string
  modelId: string
  reasoning: BuddyThinkingLevel | null
  serviceTier: BuddyServiceTier | null
}

export function applyBuddyModelSelection(
  current: BuddyModelSelectionValue | null,
  next: PinnedModelRef | null,
): BuddyModelSelectionValue | null {
  if (!next)
    return null
  const sameModel = current?.providerId === next.providerId && current.modelId === next.modelId
  return {
    providerId: next.providerId,
    modelId: next.modelId,
    reasoning: next.reasoning,
    serviceTier: sameModel ? current?.serviceTier ?? null : null,
  }
}
