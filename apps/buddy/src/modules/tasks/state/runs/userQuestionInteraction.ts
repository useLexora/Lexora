import type { UserQuestionAnswer, UserQuestionRequest } from '@buddy-shared/questions/userQuestionApi'
import { shallowRef } from 'vue'

export type UserQuestionFormDefinition = Pick<UserQuestionRequest, 'id' | 'runId' | 'buddyName' | 'questions'>

export function createUserQuestionInteractionState() {
  return {
    drafts: shallowRef(new Map<string, UserQuestionAnswer[]>()),
    expansion: shallowRef(new Map<string, boolean>()),
    selectedByScope: shallowRef(new Map<string, string>()),
    selectedQuestionIds: shallowRef(new Map<string, string>()),
    resolvingIds: shallowRef(new Set<string>()),
    errors: shallowRef(new Set<string>()),
  }
}
