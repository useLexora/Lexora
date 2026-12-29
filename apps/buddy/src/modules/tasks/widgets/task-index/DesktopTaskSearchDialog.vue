<script setup lang="ts">
import type { HistorySearchHit } from '@buddy-shared/conversation/historySearchApi'
import type { LocalSpace } from '@buddy-shared/spaces/spaceApi'
import type { TaskIndex } from '../../contracts'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { Dismiss20Regular } from '@vicons/fluent'
import { useIntersectionObserver } from '@vueuse/core'
import { NButton, NInput, NModal } from 'naive-ui'
import { computed, nextTick, shallowRef, useId, useTemplateRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import DesktopTaskSearchResult from './DesktopTaskSearchResult.vue'
import DesktopTaskSpaceFilter from './DesktopTaskSpaceFilter.vue'
import { useTaskHistorySearch } from './useTaskHistorySearch'

const props = defineProps<{
  search: TaskIndex['history']['search']
  language: BuddyLocale
  spaces: readonly LocalSpace[]
  show: boolean
}>()
const emit = defineEmits<{
  'openTask': [hit: HistorySearchHit, query: string]
  'update:show': [show: boolean]
}>()

const { t } = useBuddyI18n(() => props.language)
const input = useTemplateRef('input')
const results = useTemplateRef<HTMLElement>('results')
const endOfResults = useTemplateRef<HTMLElement>('endOfResults')
const listId = useId()
const { query, spaceId, normalizedQuery, items, total, loading, failed, indexing, nextCursor, loadMore } = useTaskHistorySearch({
  show: () => props.show,
  search: input => props.search(input),
})
const pattern = computed(() => new RegExp(`(${RegExp.escape(normalizedQuery.value)})`, 'iu'))
const dateFormat = computed(() => new Intl.DateTimeFormat(props.language, { dateStyle: 'medium', timeStyle: 'short' }))
const spaceNames = computed(() => new Map(props.spaces.map(space => [space.id, space.name])))
const selectedId = shallowRef<string | null>(null)
const selected = computed(() => Math.max(0, items.value.findIndex(item => item.conversationId === selectedId.value)))

watch(() => props.show, (show) => {
  if (show) {
    query.value = ''
    spaceId.value = undefined
  }
}, { flush: 'sync' })
watch([normalizedQuery, spaceId], () => {
  selectedId.value = null
  results.value?.scrollTo(0, 0)
})

useIntersectionObserver(endOfResults, ([entry]) => {
  if (entry?.isIntersecting && entry.target === endOfResults.value && !failed.value)
    void loadMore()
}, { root: results, rootMargin: '0px 0px 160px 0px' })

function select(index: number) {
  selectedId.value = items.value[index]?.conversationId ?? null
  void nextTick(() => results.value?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' }))
}

async function more() {
  const previous = items.value
  const current = selected.value
  input.value?.focus()
  await loadMore()
  if (items.value.length > previous.length && items.value[current] === previous[current] && current === selected.value)
    select(previous.length)
}

function keydown(event: KeyboardEvent) {
  if (event.isComposing || !['ArrowDown', 'ArrowUp', 'Enter'].includes(event.key))
    return
  event.preventDefault()
  event.stopPropagation()
  if (event.key === 'Enter') {
    const hit = items.value[selected.value]
    if (hit)
      emit('openTask', hit, normalizedQuery.value)
    else if (failed.value)
      void more()
    return
  }
  if (!items.value.length)
    return
  if (event.key === 'ArrowDown' && selected.value === items.value.length - 1 && nextCursor.value) {
    void more()
    return
  }
  select((selected.value + (event.key === 'ArrowDown' ? 1 : -1) + items.value.length) % items.value.length)
}
</script>

<template>
  <NModal :show="show" @update:show="emit('update:show', $event)">
    <div
      class="desktop-task-search-dialog mx-auto mt-[12vh] w-[min(42rem,calc(100vw-2rem))] rounded-control bg-raised shadow-overlay border border-solid border-border"
      role="dialog" aria-modal="true" :aria-label="t('desktop.search.title')"
    >
      <div class="flex min-w-0 items-center gap-2 p-2">
        <NInput
          ref="input" v-model:value="query" autofocus clearable :maxlength="200" :bordered="false"
          class="min-w-0 flex-1" size="large" :placeholder="t('desktop.search.placeholder')"
          :input-props="{
            'role': 'combobox',
            'aria-label': t('desktop.search.title'),
            'aria-autocomplete': 'list',
            'aria-expanded': !!items.length,
            'aria-controls': items.length ? listId : undefined,
            'aria-activedescendant': items.length ? `${listId}-${selected}` : undefined,
          }"
          @keydown="keydown"
        >
          <template #prefix>
            <DesktopIcon name="toolSearch" :size="18" class="text-muted" />
          </template>
        </NInput>
        <DesktopTaskSpaceFilter
          v-model:space-id="spaceId" class="max-w-[30%] w-36" size="small" :spaces="spaces" :language="language"
          data-testid="task-search-space-filter" @update:space-id="nextTick(() => input?.focus())"
        />
        <NButton quaternary class="buddy-icon-button" :aria-label="t('common.close')" @click="emit('update:show', false)">
          <template #icon>
            <DesktopIcon :component="Dismiss20Regular" />
          </template>
        </NButton>
      </div>
      <div v-if="normalizedQuery" class="border-t border-t-solid border-t-border p-2 text-muted text-sidebar-section">
        <div v-if="items.length || (indexing && !failed)" role="status" class="flex flex-wrap justify-between gap-2 px-3 py-1">
          <span v-if="items.length">{{ t('desktop.search.taskCount', { count: total }) }}</span>
          <span v-if="indexing && !failed">{{ t('desktop.search.indexing') }}</span>
        </div>
        <div
          v-if="items.length" :id="listId" ref="results" class="desktop-task-search-dialog__results max-h-[54vh] overflow-x-hidden overflow-y-auto overscroll-contain"
          role="listbox" :aria-label="t('desktop.search.title')" :aria-busy="loading"
        >
          <DesktopTaskSearchResult
            v-for="(hit, index) in items" :id="`${listId}-${index}`" :key="hit.conversationId"
            :hit="hit" :pattern="pattern" :language="language" :time="dateFormat.format(new Date(hit.createdAt))"
            :space="hit.spaceId === null ? t('desktop.archive.unbound') : spaceNames.get(hit.spaceId) ?? t('desktop.archive.unknownSpace')"
            :selected="index === selected" @mousemove="selectedId = hit.conversationId" @mousedown.prevent @click="emit('openTask', hit, normalizedQuery)"
          />
          <div v-if="nextCursor && !failed" :key="nextCursor" ref="endOfResults" aria-hidden="true" class="h-px" />
        </div>
        <div v-else-if="!indexing && !failed" role="status" class="px-3 py-2">
          {{ loading ? t('common.loading') : t('desktop.search.noResults') }}
        </div>
        <div v-if="failed" class="flex items-center justify-center gap-2 pt-1">
          <span role="alert">{{ t('desktop.search.failed') }}</span>
          <NButton size="small" quaternary @click="more">
            {{ t('desktop.tasks.retryHistory') }}
          </NButton>
        </div>
      </div>
    </div>
  </NModal>
</template>
