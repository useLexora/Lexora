import { describe, expect, it } from 'vitest'
import { applyBuddyModelSelection } from '../buddyModelSelection'

describe('buddy model selection', () => {
  const current = {
    providerId: 'provider',
    modelId: 'model',
    reasoning: 'low' as const,
    serviceTier: 'priority' as const,
  }

  it('preserves a stored service tier when only the reasoning effort changes', () => {
    expect(applyBuddyModelSelection(current, { ...current, reasoning: 'high' })).toEqual({
      ...current,
      reasoning: 'high',
    })
  })

  it('drops the stored service tier when the model changes or the selection is cleared', () => {
    expect(applyBuddyModelSelection(current, { providerId: 'provider', modelId: 'other', reasoning: 'medium' })).toEqual({
      providerId: 'provider',
      modelId: 'other',
      reasoning: 'medium',
      serviceTier: null,
    })
    expect(applyBuddyModelSelection(current, null)).toBeNull()
    expect(applyBuddyModelSelection(null, { providerId: 'provider', modelId: 'model', reasoning: null })).toEqual({
      providerId: 'provider',
      modelId: 'model',
      reasoning: null,
      serviceTier: null,
    })
  })
})
