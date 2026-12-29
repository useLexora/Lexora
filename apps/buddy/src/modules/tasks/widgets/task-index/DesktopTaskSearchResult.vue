<script setup lang="ts">
import type { HistorySearchHit } from '@buddy-shared/conversation/historySearchApi'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { computed } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'

const props = defineProps<{
  hit: HistorySearchHit
  pattern: RegExp
  space: string
  language: BuddyLocale
  time: string
  selected: boolean
}>()
const { t } = useBuddyI18n(() => props.language)
const title = computed(() => (props.hit.title?.trim() || t('desktop.tasks.untitled')).split(props.pattern))
const snippet = computed(() => props.hit.kind === 'message' ? props.hit.snippet.split(props.pattern) : [])
</script>

<template>
  <button
    type="button" role="option" tabindex="-1" :aria-selected="selected"
    class="desktop-task-search-dialog__result grid grid-cols-1 box-border w-full min-w-0 gap-1 border-0 rounded-menu-item py-2 px-3 text-left cursor-pointer ui-focus-ring"
    :class="selected ? 'bg-selected text-selected-fg' : 'bg-transparent text-strong'"
  >
    <span class="flex min-w-0 items-baseline gap-3">
      <strong class="min-w-0 flex-1 truncate text-sidebar-item font-medium">
        <template v-for="(part, index) in title" :key="index">
          <mark v-if="index % 2" class="bg-accent-surface text-accent-on-surface font-semibold">{{ part }}</mark><template v-else>{{ part }}</template>
        </template>
      </strong>
      <time :datetime="hit.createdAt" class="shrink-0 text-sidebar-section text-muted">{{ time }}</time>
    </span>
    <span v-if="snippet.length" class="min-w-0 line-clamp-2 break-all text-[13px] leading-5 text-fg">
      <template v-for="(part, index) in snippet" :key="index">
        <mark v-if="index % 2" class="bg-accent-surface text-accent-on-surface font-semibold">{{ part }}</mark><template v-else>{{ part }}</template>
      </template>
    </span>
    <span class="flex min-w-0 items-baseline gap-3 text-sidebar-section text-muted">
      <span class="min-w-0 flex-1 truncate">{{ space }}</span>
      <span v-if="hit.matchCount" class="shrink-0">{{ t('desktop.search.matches', { count: hit.matchCount }) }}</span>
    </span>
  </button>
</template>
