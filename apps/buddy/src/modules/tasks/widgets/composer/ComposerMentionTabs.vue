<script setup lang="ts">
import type { MentionEntryKindFilter, MentionTab } from '../../model/composer/mentionTypeFilter'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { Filter16Regular } from '@vicons/fluent'
import { computed, shallowRef, useTemplateRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { ContentWindowPopover } from '@/platform/desktop/contentWindowOverlays'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import { mentionTabs } from '../../model/composer/mentionTypeFilter'

const props = defineProps<{
  language: BuddyLocale
  panelId: string
  tab: MentionTab
  filter?: MentionEntryKindFilter
}>()
const emit = defineEmits<{
  changeTab: [tab: MentionTab]
  changeFilter: [kind?: MentionEntryKindFilter]
}>()
const { t } = useBuddyI18n(() => props.language)
const list = useTemplateRef<HTMLElement>('list')
const menuOpen = shallowRef(false)
const filters = computed(() => [
  { key: 'all', label: t('desktop.chat.mentionAnyType') },
  { key: 'file', label: t('desktop.chat.mentionFilesOnly') },
  { key: 'directory', label: t('desktop.chat.mentionFoldersOnly') },
])
const filterLabel = computed(() => filters.value.find(item => item.key === (props.filter ?? 'all'))!.label)

function changeFilter(value: string) {
  menuOpen.value = false
  emit('changeFilter', value === 'file' || value === 'directory' ? value : undefined)
}

watch(() => props.tab, () => {
  menuOpen.value = false
  const active = list.value?.querySelector<HTMLElement>('[aria-selected="true"]')
  active?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
}, { flush: 'post' })
</script>

<template>
  <div class="mention-header flex flex-none items-center min-w-0" @mousedown.prevent>
    <div ref="list" class="mention-tabs flex min-w-0 flex-1" role="tablist" :aria-label="t('desktop.chat.sourcePickerSuggestions')">
      <button
        v-for="item in mentionTabs" :id="`${panelId}-${item}`" :key="item" type="button" role="tab" tabindex="-1"
        :title="`${t('desktop.chat.mentionSwitch')} · Alt + ↑ / ↓`" aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
        :aria-selected="tab === item" :aria-controls="panelId" class="mention-tab text-muted cursor-pointer hover:text-strong ui-focus-ring"
        @click="emit('changeTab', item)"
      >
        {{ t(`desktop.chat.mentionTab.${item}`) }}
      </button>
    </div>
    <ContentWindowPopover v-if="tab === 'files'" v-model:show="menuOpen" trigger="click" placement="bottom-end" :show-arrow="false" :theme-overrides="{ padding: '4px' }">
      <template #trigger="triggerProps">
        <button
          v-bind="triggerProps" type="button" tabindex="-1" aria-haspopup="menu" :aria-expanded="menuOpen" :title="filterLabel" :aria-label="filterLabel"
          class="mention-filter flex flex-none items-center gap-1 text-muted hover:text-strong cursor-pointer border-0 bg-transparent rounded-micro hover:bg-hover ui-focus-ring"
          :class="{ 'text-accent-text': filter }"
        >
          <DesktopIcon :component="Filter16Regular" :size="15" />
          <span v-if="filter">{{ filterLabel }}</span>
        </button>
      </template>
      <div role="menu" :aria-label="t('desktop.chat.mentionAnyType')" class="grid gap-0.5" @mousedown.prevent>
        <button
          v-for="item in filters" :key="item.key" type="button" role="menuitemradio" tabindex="-1" :aria-checked="item.key === (filter ?? 'all')"
          class="text-left px-3 py-1.5 rounded-micro border-0 text-xs cursor-pointer hover:bg-hover"
          :class="item.key === (filter ?? 'all') ? 'bg-selected text-selected-fg' : 'bg-transparent text-fg'"
          @click="changeFilter(item.key)"
        >
          {{ item.label }}
        </button>
      </div>
    </ContentWindowPopover>
  </div>
</template>

<style scoped lang="scss">
.mention-header {
  padding: 4px 6px 0;
  background: var(--buddy-state-hover);
  box-shadow: inset 0 -1px var(--buddy-border-subtle);
}

.mention-tabs {
  overflow-x: auto;
  scrollbar-width: none;
  gap: 2px;
}

.mention-tab {
  flex: none;
  height: 30px;
  padding: 0 clamp(8px, 2cqw, 16px);
  border: 1px solid transparent;
  border-bottom: 0;
  border-radius: 7px 7px 0 0;
  background: transparent;
  font-size: 12px;
  white-space: nowrap;

  &[aria-selected='true'] {
    color: var(--buddy-text-strong);
    font-weight: 600;
    background: var(--buddy-surface-raised);
    border-color: var(--buddy-border-subtle);
  }
}

.mention-filter {
  min-height: 24px;
  margin-bottom: 4px;
  font-size: 11px;
}

@container (max-width: 21rem) {
  .mention-filter span { display: none; }
}
</style>
