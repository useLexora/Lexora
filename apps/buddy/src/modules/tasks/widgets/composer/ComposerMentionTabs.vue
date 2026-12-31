<script setup lang="ts">
import type { MentionEntryKindFilter, MentionTab } from '../../model/composer/mentionTypeFilter'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { composerMentionTabSwitchLabel, DEFAULT_COMPOSER_MENTION_NEXT_TAB_SHORTCUT, DEFAULT_COMPOSER_MENTION_PREVIOUS_TAB_SHORTCUT } from '@buddy-shared/shortcuts/composerMentionShortcut'
import { resolvedKeybinding } from '@buddy-shared/shortcuts/keybinding'
import { Chat20Regular, Filter16Regular, Folder20Regular, Globe20Regular, Grid20Regular, People20Regular, TextQuote20Regular } from '@vicons/fluent'
import { useEventListener } from '@vueuse/core'
import { computed, shallowRef, useTemplateRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { ContentWindowPopover, ContentWindowTooltip } from '@/platform/desktop/contentWindowOverlays'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import { mentionTabs } from '../../model/composer/mentionTypeFilter'

const props = defineProps<{
  language: BuddyLocale
  panelId: string
  tab: MentionTab
  filter?: MentionEntryKindFilter
  previousTabShortcut?: string
  nextTabShortcut?: string
  platform?: string
}>()
const emit = defineEmits<{
  changeTab: [tab: MentionTab]
  changeFilter: [kind?: MentionEntryKindFilter]
}>()
const { t } = useBuddyI18n(() => props.language)
const icons = { all: Grid20Regular, files: Folder20Regular, actors: People20Regular, sessions: Chat20Regular, pages: Globe20Regular, quotes: TextQuote20Regular }
const list = useTemplateRef<HTMLElement>('list')
const menuOpen = shallowRef(false)
const highlightedFilter = shallowRef(0)
const filters = computed(() => [
  { kind: undefined, label: t('desktop.chat.mentionAnyType') },
  { kind: 'file', label: t('desktop.chat.mentionFilesOnly'), prefix: '@fi:' },
  { kind: 'directory', label: t('desktop.chat.mentionFoldersOnly'), prefix: '@fo:' },
] as const)
const filterIndex = computed(() => filters.value.findIndex(item => item.kind === props.filter))
const filterLabel = computed(() => filters.value[filterIndex.value]!.label)
const previousTabShortcut = computed(() => props.previousTabShortcut ?? DEFAULT_COMPOSER_MENTION_PREVIOUS_TAB_SHORTCUT)
const nextTabShortcut = computed(() => props.nextTabShortcut ?? DEFAULT_COMPOSER_MENTION_NEXT_TAB_SHORTCUT)
const platform = computed(() => props.platform ?? 'linux')
const switchLabel = computed(() => composerMentionTabSwitchLabel(previousTabShortcut.value, nextTabShortcut.value, platform.value))
const switchKeys = computed(() => [resolvedKeybinding(previousTabShortcut.value, platform.value), resolvedKeybinding(nextTabShortcut.value, platform.value)].join(' '))

function changeFilter(kind?: MentionEntryKindFilter) {
  menuOpen.value = false
  emit('changeFilter', kind)
}

watch(menuOpen, () => {
  highlightedFilter.value = filterIndex.value
})
useEventListener(() => menuOpen.value ? list.value?.ownerDocument : null, 'keydown', (event: KeyboardEvent) => {
  if (event.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey)
    return
  if (!['Escape', 'Enter', 'ArrowDown', 'ArrowUp'].includes(event.key)) {
    menuOpen.value = false
    return
  }
  event.stopPropagation()
  event.preventDefault()
  if (event.key === 'Escape')
    menuOpen.value = false
  else if (event.key === 'Enter')
    changeFilter(filters.value[highlightedFilter.value]!.kind)
  else
    highlightedFilter.value = (highlightedFilter.value + (event.key === 'ArrowDown' ? 1 : -1) + filters.value.length) % filters.value.length
}, { capture: true })

watch([list, () => props.tab], () => {
  menuOpen.value = false
  const strip = list.value
  if (strip && strip.scrollWidth > strip.clientWidth) {
    const active = strip.querySelector<HTMLElement>('[aria-selected="true"]')
    if (active)
      strip.scrollLeft = active.offsetLeft - (strip.clientWidth - active.offsetWidth) / 2
  }
}, { flush: 'post' })
</script>

<template>
  <div class="mention-header flex flex-none items-center min-w-0 gap-2 pt-1.5 pr-2.5" @mousedown.prevent>
    <div ref="list" class="mention-tabs relative flex min-w-0 flex-1" role="tablist" :aria-label="t('desktop.chat.sourcePickerSuggestions')">
      <button
        v-for="item in mentionTabs" :id="`${panelId}-${item}`" :key="item" type="button" role="tab" tabindex="-1"
        :aria-label="t(`desktop.chat.mentionTab.${item}`)"
        :aria-keyshortcuts="switchKeys"
        :aria-selected="tab === item" :aria-controls="panelId"
        class="mention-tab relative inline-flex flex-none items-center justify-center border-0 bg-transparent cursor-pointer whitespace-nowrap text-muted ui-focus-ring"
        @click="emit('changeTab', item)"
      >
        <span class="mention-tab__label">{{ t(`desktop.chat.mentionTab.${item}`) }}</span>
        <ContentWindowTooltip :delay="400" placement="top">
          <template #trigger>
            <span class="mention-tab__icon absolute inset-0 items-center justify-center"><DesktopIcon :component="icons[item]" :size="16" /></span>
          </template>
          {{ t(`desktop.chat.mentionTab.${item}`) }} · {{ switchLabel }} {{ t('desktop.chat.mentionSwitch') }}
        </ContentWindowTooltip>
      </button>
    </div>
    <ContentWindowPopover v-if="tab === 'files'" v-model:show="menuOpen" trigger="click" placement="bottom-end" :show-arrow="false" :theme-overrides="{ padding: '4px' }">
      <template #trigger="triggerProps">
        <ContentWindowTooltip :disabled="menuOpen" :delay="400">
          <template #trigger>
            <button
              v-bind="triggerProps" type="button" tabindex="-1" aria-haspopup="menu" :aria-expanded="menuOpen" :aria-label="filterLabel"
              class="mention-filter flex flex-none items-center justify-center mb-1 h-7 gap-1 px-1.5 text-xs cursor-pointer border-0 rounded-micro ui-focus-ring"
              :class="filter ? 'text-accent-text bg-accent-subtle' : 'text-muted hover:text-strong bg-transparent hover:bg-hover'"
            >
              <DesktopIcon :component="Filter16Regular" :size="16" />
              <span>{{ filterLabel }}</span>
            </button>
          </template>
          {{ filterLabel }}
        </ContentWindowTooltip>
      </template>
      <div role="menu" :aria-label="t('desktop.chat.mentionAnyType')" class="grid gap-0.5" @mousedown.prevent>
        <button
          v-for="(item, index) in filters" :key="item.kind ?? 'all'" type="button" role="menuitemradio" tabindex="-1" :aria-checked="index === filterIndex"
          class="flex items-center justify-between gap-5 px-3 py-1.5 rounded-micro border-0 text-xs cursor-pointer"
          :class="[index === filterIndex ? 'text-accent-text font-600' : 'text-fg', index === highlightedFilter ? 'bg-hover' : 'bg-transparent']"
          @pointermove="highlightedFilter = index" @click="changeFilter(item.kind)"
        >
          {{ item.label }}
          <span v-if="'prefix' in item" aria-hidden="true" class="text-muted font-mono font-400">{{ item.prefix }}</span>
        </button>
      </div>
    </ContentWindowPopover>
    <span class="mention-switch-hint inline-flex flex-none items-center gap-1.5 mb-1 px-1 whitespace-nowrap text-muted text-[11px] leading-[18px]">
      <kbd class="font-[inherit]">{{ switchLabel }}</kbd>{{ t('desktop.chat.mentionSwitch') }}
    </span>
  </div>
</template>

<style scoped lang="scss">
.mention-header {
  --tab-radius: min(12px, calc(var(--buddy-composer-control-radius) * 1.25));
  --tab-shoulder: min(9px, var(--tab-radius));
  --tab-strip: color-mix(in srgb, var(--buddy-text-strong) 7%, var(--buddy-surface-raised));
  background: var(--tab-strip);
}

.mention-tabs {
  padding-inline: calc(var(--tab-shoulder) + 2px);
  scroll-padding-inline: calc(var(--tab-shoulder) + 2px);
  overflow-x: auto;
  scrollbar-width: none;
}

.mention-tab {
  height: 32px;
  padding: 0 clamp(7px, calc(5cqw - 9px), 18px);
  font-size: 13px;
  font-weight: 500;
  line-height: 20px;
  border-radius: var(--tab-radius) var(--tab-radius) 0 0;
}

.mention-tab:is(:hover, [aria-selected='true']) {
  --tab-fill: color-mix(in srgb, var(--buddy-surface-raised) 55%, var(--tab-strip));
  z-index: 1;
  color: var(--buddy-text-strong);
  background: var(--tab-fill);

  &[aria-selected='true'] {
    --tab-fill: var(--buddy-surface-raised);
    z-index: 2;
  }

  &::before,
  &::after {
    content: '';
    position: absolute;
    pointer-events: none;
    bottom: 0;
    width: var(--tab-shoulder);
    height: var(--tab-shoulder);
    background: radial-gradient(circle at top left, transparent calc(var(--tab-shoulder) - 0.5px), var(--tab-fill) calc(var(--tab-shoulder) + 0.5px));
  }

  &::before {
    right: 100%;
  }

  &::after {
    left: 100%;
    transform: scaleX(-1);
  }
}

.mention-tab__icon {
  display: none;
}

@container (max-width: 46rem) {
  .mention-switch-hint {
    display: none;
  }
}

@container (max-width: 38rem) {
  .mention-filter span {
    display: none;
  }
}

@container (max-width: 30rem) {
  .mention-tab {
    padding-inline: 5px;
    font-size: 12px;
  }
}

@container (max-width: 22rem) {
  .mention-header {
    gap: 2px;
    padding-right: 6px;
  }

  .mention-tab {
    flex: 1 1 0;
    min-width: 0;
    padding: 0;
  }

  .mention-tab__label {
    display: none;
  }

  .mention-tab__icon {
    display: inline-flex;
  }
}
</style>
