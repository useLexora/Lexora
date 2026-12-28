<script setup lang="ts">
import type { LocalSpace } from '@buddy-shared/spaces/spaceApi'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { NSelect } from 'naive-ui'
import { computed } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'

const props = defineProps<{ spaces: readonly LocalSpace[], language: BuddyLocale }>()
const spaceId = defineModel<string | null | undefined>('spaceId')
const { t } = useBuddyI18n(() => props.language)
const value = computed({
  get: () => spaceId.value === undefined ? 'all' : spaceId.value === null ? 'unbound' : `space:${spaceId.value}`,
  set: (value: string) => { spaceId.value = value === 'all' ? undefined : value === 'unbound' ? null : value.slice(6) },
})
const options = computed(() => [
  { value: 'all', label: t('desktop.archive.allSpaces') },
  ...[...props.spaces].sort((a, b) => a.name.localeCompare(b.name, props.language)).map(space => ({
    value: `space:${space.id}`,
    label: space.name,
  })),
  { value: 'unbound', label: t('desktop.archive.unbound') },
])
</script>

<template>
  <NSelect v-model:value="value" :options="options" :aria-label="t('desktop.archive.filterSpace')" class="min-w-0" />
</template>
