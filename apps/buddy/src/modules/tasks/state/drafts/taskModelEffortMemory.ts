import type { BuddyThinkingLevel } from '@buddy-shared/conversation/modelSelection'
import type { LocalRuntimeModelOption } from '@buddy-shared/providers/providerApi'

function effortKey(model: LocalRuntimeModelOption): string {
  return `lexora.taskModelEffort.${JSON.stringify([model.providerId, model.modelId])}`
}

export function readTaskModelEffort(model: LocalRuntimeModelOption): BuddyThinkingLevel | null {
  try {
    const saved = localStorage.getItem(effortKey(model))
    return model.reasoningOptions.find(level => level === saved) ?? null
  }
  catch {
    return null
  }
}

export function rememberTaskModelEffort(model: LocalRuntimeModelOption, effort: BuddyThinkingLevel): void {
  try {
    localStorage.setItem(effortKey(model), effort)
  }
  catch {
    // A storage failure should not prevent changing the current conversation.
  }
}
