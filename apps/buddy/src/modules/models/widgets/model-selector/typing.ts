import type { BuddyThinkingLevel } from '@buddy-shared/conversation/modelSelection'

export type ModelSelectorPanel = 'advanced' | 'main'

export interface ReasoningSelectorOption {
  label: string
  value: BuddyThinkingLevel
}

export interface ReasoningFieldState {
  dragging: boolean
  progress: number
}
