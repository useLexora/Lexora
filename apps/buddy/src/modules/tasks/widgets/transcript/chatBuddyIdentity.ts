import type { LocalRun } from '@buddy-shared/runs/runApi'
import type { InjectionKey, Ref } from 'vue'
import { BUILTIN_BUDDY_ID } from '@buddy-shared/buddies/buddyApi'
import { computed, inject, provide } from 'vue'

export const chatBuddyIdentitiesKey: InjectionKey<Readonly<Ref<ReadonlyMap<string, string>>>> = Symbol('chatBuddyIdentity')

export function provideChatBuddyIdentity(runs: () => readonly Pick<LocalRun, 'id' | 'buddyId'>[]) {
  provide(chatBuddyIdentitiesKey, computed(() => new Map(runs().map(run => [run.id, run.buddyId]))))
}

export function useChatBuddyId(runId: () => string | null | undefined, fallbackId = BUILTIN_BUDDY_ID) {
  const runs = inject(chatBuddyIdentitiesKey, null)
  return computed(() => runs?.value.get(runId() ?? '') ?? fallbackId)
}
