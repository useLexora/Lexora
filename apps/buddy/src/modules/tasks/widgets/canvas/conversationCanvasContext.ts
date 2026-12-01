import type { LocalArtifact } from '@buddy-shared/artifacts/artifactApi'
import type { InjectionKey, Ref } from 'vue'
import type { ConversationCanvasDirection, ConversationCanvasNode } from '../../model/canvas/conversationCanvasLayout'
import type { BuddyLocale } from '@/i18n/buddyI18n'

export interface ConversationCanvasData {
  message: ConversationCanvasNode
  direction: ConversationCanvasDirection
  canMutate: boolean
}

export const conversationCanvasRendering: InjectionKey<{
  simplified: Readonly<Ref<boolean>>
  interacting: Readonly<Ref<boolean>>
}> = Symbol('conversationCanvasRendering')

export const conversationCanvasActions: InjectionKey<{
  canBeginFollowup: Readonly<Ref<boolean>>
  language: Readonly<Ref<BuddyLocale>>
  active: Readonly<Ref<boolean>>
  selectedNodeId: Readonly<Ref<string | null>>
  open: (id: string) => void
  edit: (id: string) => void
  followup: (id: string) => void
  retry: (id: string) => void
  openArtifact: (artifact: LocalArtifact) => void
  openQuote: (messageId: string, quoteId: string) => void
}> = Symbol('conversationCanvasActions')
