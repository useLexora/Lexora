import type { BuddySummary } from '@buddy-shared/buddies/buddyApi'
import type { InjectionKey, MaybeRefOrGetter } from 'vue'
import { computed, inject, toValue, watch } from 'vue'
import { useBuddiesContext } from '../buddiesContext'

export const cachedBuddyProfilesKey: InjectionKey<ReadonlyMap<string, BuddySummary>> = Symbol('cached-buddy-profiles')

export function useBuddyIdentity(id: MaybeRefOrGetter<string>) {
  const cached = inject(cachedBuddyProfilesKey, null)
  if (cached)
    return computed(() => cached.get(toValue(id)) ?? null)
  const { profiles, load, ready } = useBuddiesContext()
  watch(() => [toValue(id), ready.value] as const, ([value, available]) => {
    if (available && value)
      void load(value)
  }, { immediate: true })
  return computed(() => profiles.get(toValue(id)) ?? null)
}
