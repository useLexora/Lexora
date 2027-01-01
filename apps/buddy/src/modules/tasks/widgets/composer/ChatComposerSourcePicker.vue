<script setup lang="ts">
import type { BuddyComposerDirectory } from '@buddy-shared/conversation/composerResource'
import type { ComposerMentionShortcutLabels } from '@buddy-shared/shortcuts/composerMentionShortcut'
import type { MentionSelection } from '../../model/composer/composerMentionMultiSelect'
import type { MentionTab } from '../../model/composer/mentionTypeFilter'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import type { ChatComposerSessionScope, ChatPromptContextOption } from '@/modules/prompt-input'
import { composerReferencePath } from '@buddy-shared/conversation/composerReferencePath'
import { ArrowLeft20Regular, CheckboxChecked16Filled, CheckboxUnchecked16Regular } from '@vicons/fluent'
import { useResizeObserver } from '@vueuse/core'
import { NButton } from 'naive-ui'
import { computed, shallowRef, useId, useTemplateRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import { canSelectMention, suggestionOptionKey } from '../../model/composer/composerMentionMultiSelect'
import { composerPathHints } from '../../model/composer/composerPathHints'
import { mentionCategories } from '../../model/composer/mentionTypeFilter'
import ChatComposerDirectoryHeader from './ChatComposerDirectoryHeader.vue'
import ChatComposerSourceFooter from './ChatComposerSourceFooter.vue'
import ChatComposerSourceIcon from './ChatComposerSourceIcon.vue'
import ChatComposerSourceLabel from './ChatComposerSourceLabel.vue'
import { composerParentDirectory, describeChatComposerSource, getChatComposerSourceRoot } from './chatComposerSourcePresentation'

const props = withDefaults(defineProps<{
  activeIndex?: number
  keyboardNavigation?: boolean
  accessibleLabel: string
  emptyLabel: string
  filesOnly?: boolean
  language: BuddyLocale
  loading?: boolean
  stale?: boolean
  loadingLabel: string
  options: ReadonlyArray<ChatPromptContextOption>
  directory?: BuddyComposerDirectory
  visitedDirectories?: ReadonlySet<string>
  deepSearch?: boolean
  sessionScope?: ChatComposerSessionScope
  hasMoreSessions?: boolean
  selectedMentions?: MentionSelection
  shortcutLabels?: ComposerMentionShortcutLabels
  tab?: MentionTab
  filtered?: boolean
  reediting?: boolean
}>(), {
  activeIndex: -1,
  keyboardNavigation: undefined,
  filesOnly: false,
  loading: false,
  deepSearch: false,
})

const emit = defineEmits<{
  select: [option: ChatPromptContextOption]
  enterDirectory: [option: ChatPromptContextOption]
  toggleSelection: [option: ChatPromptContextOption, range?: boolean]
  confirmSelection: []
  clearSelection: []
  highlight: [index: number]
  navigate: [path?: string]
  leaveSessions: []
  deepSearchChange: [value: boolean]
}>()

defineSlots<{
  header?: (props: { panelId: string }) => unknown
  notice?: () => unknown
  extra?: () => unknown
}>()

const { t } = useBuddyI18n(() => props.language)
const panelId = useId()
const list = useTemplateRef<HTMLElement>('list')
const visibleOptions = computed(() => props.options.filter(option => (
  (!props.filesOnly || option.kind === 'file') && (!props.filesOnly || option.source || option.resourceId)
)))
const groups = computed(() => {
  const byCategory = new Map<string, ChatPromptContextOption[]>()
  for (const option of visibleOptions.value) {
    const category = option.category ?? ''
    const group = byCategory.get(category)
    if (group)
      group.push(option)
    else
      byCategory.set(category, [option])
  }
  return mentionCategories.map(category => ({ category, options: byCategory.get(category) ?? [] }))
})
const initialRows = 8
const rowLimit = shallowRef(initialRows)
watch([() => props.stale, () => props.tab, () => props.directory?.path, () => props.directory?.query], () => {
  rowLimit.value = Math.max(initialRows, props.activeIndex + 1)
})
watch(() => props.activeIndex, (position) => {
  if (position >= rowLimit.value - 1)
    rowLimit.value = position + initialRows
}, { immediate: true })

function showScrolledRows() {
  const container = list.value
  if (!container || rowLimit.value >= visibleOptions.value.length)
    return
  const height = container.querySelector<HTMLElement>('.chat-composer-source-picker__row')?.offsetHeight
  if (height)
    rowLimit.value = Math.max(rowLimit.value, Math.ceil((container.scrollTop + container.clientHeight) / height) + initialRows)
}

let pointerHighlighted = false
watch(() => [props.activeIndex, props.options] as const, ([nextIndex, nextOptions], [prevIndex, prevOptions]) => {
  const skipScroll = pointerHighlighted && nextOptions === prevOptions && nextIndex !== prevIndex
  pointerHighlighted = false
  if (skipScroll)
    return
  const container = list.value
  if (container && props.selectedMentions && nextIndex === 0 && prevIndex !== 0) {
    container.scrollTop = 0
    return
  }
  revealActiveOption()
}, { flush: 'post' })
useResizeObserver(list, revealActiveOption)

function revealActiveOption() {
  const container = list.value
  const active = container?.querySelector<HTMLElement>('.is-active [role="option"]')
  if (!container || !active)
    return
  const offset = 6
  const top = active.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop
  if (top - offset < container.scrollTop)
    container.scrollTop = Math.max(0, top - offset)
  else if (top + active.offsetHeight + offset > container.scrollTop + container.clientHeight)
    container.scrollTop = top + active.offsetHeight + offset - container.clientHeight
}

const keyboardNavigation = computed(() => props.keyboardNavigation ?? props.activeIndex >= 0)
const canGoBack = computed(() => Boolean(props.sessionScope || (props.directory && composerParentDirectory(props.directory) !== null)))
const showShortcuts = computed(() => keyboardNavigation.value && (props.selectedMentions || visibleOptions.value.length > 0 || canGoBack.value))
const selecting = computed(() => Boolean(props.selectedMentions?.size))
const toggleLabel = computed(() => [t('desktop.chat.sourcePickerToggleSelect'), props.shortcutLabels?.multiSelect].filter(Boolean).join(' · '))
function isOptionSelected(option: ChatPromptContextOption): boolean {
  return Boolean(props.selectedMentions?.has(suggestionOptionKey(option)))
}
const directoryCategory = computed(() => props.directory && composerReferencePath(props.directory.path, props.directory.workingDirectory) === props.directory.path ? 'external' : 'space')
const groupedOptions = computed(() => {
  const indices = new Map(props.options.map((option, index) => [option, index]))
  const paths = composerPathHints(visibleOptions.value.flatMap(option => option.kind === 'file' && option.path ? [option.path] : []))
  let offset = 0
  return groups.value.flatMap(({ category, options }) => {
    const directory = category === directoryCategory.value ? props.directory : undefined
    if (!options.length && !directory)
      return []
    const roots = new Set(options.map(getChatComposerSourceRoot))
    const root = roots.size === 1 ? [...roots][0] ?? null : null
    const count = props.keyboardNavigation ? Math.max(0, rowLimit.value - offset) : options.length
    const rows = options.slice(0, count).map((option, position) => ({
      option,
      index: indices.get(option)!,
      position: offset + position + 1,
      description: describeChatComposerSource(option, props.language, t, props.directory?.workingDirectory ?? root, props.directory?.path, props.deepSearch, option.path ? paths.get(option.path) : undefined),
    }))
    offset += options.length
    return [{ category, root, directory, rows, remaining: options.length - rows.length }]
  })
})

function skillScopeLabel(scope?: 'directory' | 'space' | 'global'): string {
  if (scope === 'directory')
    return t('desktop.skills.scope.directory')
  if (scope === 'space')
    return t('desktop.skills.scope.space')
  if (scope === 'global')
    return t('desktop.skills.scope.global')
  return ''
}

function groupLabel(category: string): string {
  if (category === 'actors')
    return t('desktop.chat.sourcePickerActors')
  if (category === 'sessions')
    return t('desktop.chat.sessionReferences')
  if (category === 'current')
    return t('desktop.chat.sourcePickerCurrent')
  if (category === 'space')
    return t('desktop.chat.sourcePickerWorkspace')
  if (category === 'history')
    return t('desktop.chat.sourcePickerHistory')
  if (category === 'external')
    return t('desktop.chat.sourcePickerExternal')
  return t('desktop.chat.sourcePickerArtifacts')
}

function select(option: ChatPromptContextOption, event: MouseEvent) {
  if (props.selectedMentions && canSelectMention(option) && (selecting.value || event.ctrlKey || event.metaKey || event.shiftKey))
    emit('toggleSelection', option, event.shiftKey)
  else
    emit('select', option)
}

function highlight(index: number, fromPointer = false) {
  if (keyboardNavigation.value && props.activeIndex !== index) {
    pointerHighlighted = fromPointer
    emit('highlight', index)
  }
}
</script>

<template>
  <div class="chat-composer-source-picker flex flex-col min-w-0 overflow-hidden border-1 border-solid border-border rounded-[0.55rem] bg-raised" :class="{ 'has-keyboard': keyboardNavigation, 'is-mention': selectedMentions, 'pt-[0.35rem]': !$slots.header }">
    <slot name="header" :panel-id="panelId" />
    <div v-if="sessionScope" class="chat-composer-source-picker__group flex items-baseline gap-[0.65rem] text-muted text-[0.62rem] font-600 pt-[0.35rem] pr-[0.4rem] pb-[0.15rem] pl-[0.4rem]">
      <NButton quaternary size="tiny" :tabindex="-1" :aria-label="t('desktop.chat.sourcePickerBack')" @mousedown.prevent @click="emit('leaveSessions')">
        <template #icon>
          <DesktopIcon :component="ArrowLeft20Regular" />
        </template>
        {{ sessionScope.title }}
      </NButton>
    </div>
    <div :id="panelId" ref="list" class="chat-composer-source-picker__list min-h-0 overflow-y-auto pt-[0.15rem] pr-[0.35rem] pb-[0.35rem] pl-[0.35rem]" :role="tab ? 'tabpanel' : undefined" :aria-labelledby="tab ? `${panelId}-${tab}` : undefined" :inert="stale" :aria-busy="loading || directory?.scan === 'scanning'" @scroll.passive="showScrolledRows">
      <div role="listbox" :aria-label="accessibleLabel" :aria-multiselectable="selectedMentions ? true : undefined">
        <span v-if="loading && !stale && !directory && !visibleOptions.length" role="status" class="chat-composer-source-picker__empty block text-muted text-[0.7rem] py-[0.55rem] px-[0.4rem]">
          {{ loadingLabel }}
        </span>
        <template v-for="group in groupedOptions" :key="group.category">
          <ChatComposerDirectoryHeader
            v-if="group.directory" :directory="group.directory" :visited-directories="visitedDirectories" :language="language" :deep-search="deepSearch"
            :back-shortcut="shortcutLabels?.back"
            @navigate="emit('navigate', $event)" @deep-search-change="emit('deepSearchChange', $event)"
          />
          <div v-else-if="group.category && (!tab || tab === 'all' || tab === 'files')" class="chat-composer-source-picker__group flex items-baseline gap-[0.65rem] text-muted text-[0.62rem] font-600 pt-[0.35rem] pr-[0.4rem] pb-[0.15rem] pl-[0.4rem]">
            <span>{{ groupLabel(group.category) }}</span>
            <span v-if="group.root" class="chat-composer-source-picker__root overflow-hidden text-muted font-400 text-ellipsis whitespace-nowrap">{{ group.root }}</span>
          </div>
          <span v-if="group.directory && group.directory.status !== 'ready'" class="chat-composer-source-picker__empty block text-muted text-[0.7rem] py-[0.55rem] px-[0.4rem]">
            {{ t(group.directory.status === 'missing' ? 'desktop.chat.mentionDirectoryMissing' : 'desktop.chat.sourcePickerDirectoryUnavailable') }}
          </span>
          <span v-else-if="group.directory && !stale && (loading || group.directory.scan === 'scanning') && !group.rows.length && !group.remaining" role="status" class="chat-composer-source-picker__empty block text-muted text-[0.7rem] py-[0.55rem] px-[0.4rem]">
            {{ loadingLabel }}
          </span>
          <span v-else-if="group.directory && group.directory.scan !== 'scanning' && !loading && !group.rows.length && !group.remaining" class="chat-composer-source-picker__empty block text-muted text-[0.7rem] py-[0.55rem] px-[0.4rem]">
            {{ t(group.directory.query || filtered || group.directory.scan === 'limited' ? 'desktop.chat.sourcePickerNoMatches' : 'desktop.chat.sourcePickerDirectoryEmpty') }}
          </span>
          <div
            v-for="{ option, index, position, description } in group.rows"
            :key="suggestionOptionKey(option)"
            class="chat-composer-source-picker__row flex items-center rounded-[0.35rem] cursor-pointer"
            :class="{
              'is-active': index === activeIndex,
              'is-checked': isOptionSelected(option),
              'is-skill': option.kind === 'skill',
            }"
            role="presentation"
            @pointermove="highlight(index, true)"
            @mousedown.prevent
            @click="select(option, $event)"
          >
            <button
              class="chat-composer-source-picker__option flex-1 min-w-0 min-h-[2.8rem] grid grid-cols-[1.4rem_minmax(0,_1fr)] items-center gap-[0.45rem] border-0 rounded-[0.35rem] bg-transparent text-strong cursor-pointer py-[0.35rem] px-[0.4rem] text-left ui-focus-ring"
              role="option"
              :aria-label="option.kind === 'file' || option.kind === 'sessionReference' ? [option.label, description].filter(Boolean).join(' ') : undefined"
              :aria-posinset="position" :aria-setsize="visibleOptions.length"
              :aria-selected="selecting ? isOptionSelected(option) : index === activeIndex"
              :tabindex="keyboardNavigation ? -1 : 0"
              type="button"
              @focus="highlight(index)"
            >
              <ChatComposerSourceIcon :option="option" />
              <span class="chat-composer-source-picker__copy grid min-w-0 gap-[0.12rem]">
                <span class="flex items-center gap-[0.35rem] min-w-0">
                  <strong class="chat-composer-source-picker__label min-w-0"><ChatComposerSourceLabel :option="option" /></strong>
                  <span
                    v-if="option.skillScope"
                    class="chat-composer-source-picker__scope flex-none inline-flex items-center py-[0.04rem] px-[0.28rem] rounded-micro leading-[1.3] border-1 border-solid border-border"
                    :class="`is-${option.skillScope}`"
                  >
                    {{ option.skillPlugin ? t('desktop.skills.pluginSource', { name: option.skillPlugin.extensionName }) : skillScopeLabel(option.skillScope) }}
                  </span>
                </span>
                <small v-if="description" class="text-left" :dir="option.kind === 'file' && option.path ? 'rtl' : undefined"><bdi dir="auto">{{ description }}</bdi></small>
              </span>
            </button>
            <button
              v-if="keyboardNavigation && ((option.entryKind === 'directory' && option.path) || option.kind === 'sessionGroup')"
              type="button" tabindex="-1" aria-keyshortcuts="Tab" :class="{ invisible: index !== activeIndex }"
              class="chat-composer-source-picker__enter inline-flex flex-none items-center justify-center gap-[5px] h-6 px-1.5 mr-1 rounded-micro border-1 border-solid border-border text-fg text-[11.5px] font-500 leading-[18px] whitespace-nowrap cursor-pointer ui-focus-ring hover:(border-accent-border-hover bg-raised text-accent-text) active:bg-accent-surface-pressed"
              @click.stop="emit('enterDirectory', option)"
            >
              {{ t('desktop.chat.sourcePickerEnterDirectory') }}<kbd aria-hidden="true" class="relative top-[1px] font-[inherit] text-[10px] font-400 text-muted">Tab</kbd>
            </button>
            <button
              v-if="selectedMentions && canSelectMention(option)"
              class="chat-composer-source-picker__check grid place-items-center flex-none rounded-micro border-0 bg-transparent text-muted hover:bg-hover hover:text-strong cursor-pointer mr-1"
              type="button" tabindex="-1" :aria-pressed="isOptionSelected(option)" :class="{ 'is-visible': selecting }"
              :aria-label="`${toggleLabel} · ${option.label}`"
              @click.stop="emit('toggleSelection', option, $event.shiftKey)"
            >
              <DesktopIcon :component="isOptionSelected(option) ? CheckboxChecked16Filled : CheckboxUnchecked16Regular" :size="18" />
            </button>
            <span v-else-if="keyboardNavigation && !selectedMentions && index === activeIndex" class="text-muted text-xs pr-2">↵ {{ t('desktop.chat.sourcePickerChoose') }}</span>
          </div>
          <div v-if="group.remaining" aria-hidden="true" :style="{ height: `${group.remaining * 2.8}rem` }" />
          <span v-if="group.directory?.scan === 'limited' || group.directory?.hasMore || (group.category === 'sessions' && hasMoreSessions)" class="chat-composer-source-picker__empty block text-muted text-[0.7rem] py-[0.55rem] px-[0.4rem]">
            {{ t('desktop.chat.sourcePickerMoreResults') }}
          </span>
        </template>
        <span v-if="!loading && !visibleOptions.length && !directory" role="status" class="chat-composer-source-picker__empty block text-muted text-[0.7rem] py-[0.55rem] px-[0.4rem]">
          {{ emptyLabel }}
        </span>
      </div>
    </div>
    <slot name="notice" />
    <ChatComposerSourceFooter
      v-if="showShortcuts || $slots.extra"
      :language="language" :active="options[activeIndex]" :has-options="Boolean(visibleOptions.length)"
      :can-go-back="canGoBack" :reediting="reediting"
      :selected-mentions="selectedMentions" :shortcut-labels="shortcutLabels"
      @toggle-selection="emit('toggleSelection', $event)" @clear-selection="emit('clearSelection')"
      @confirm-selection="emit('confirmSelection')"
    >
      <slot name="extra" />
    </ChatComposerSourceFooter>
  </div>
</template>

<style scoped lang="scss">
.chat-composer-source-picker {
  container-type: inline-size;
  max-height: min(18rem, calc(100vh - 10rem));

  &.is-mention {
    height: clamp(8.5rem, var(--chooser-available-height, 50vh), 20rem);
    max-height: calc(100vh - 10rem);
  }
}

.is-mention .chat-composer-source-picker__list {
  flex: 1;
  scrollbar-gutter: stable;
  scrollbar-width: thin;
  scrollbar-color: var(--buddy-border-strong) transparent;
  overflow-anchor: none;
}

.is-mention [role='listbox']:has(> .chat-composer-source-picker__empty:only-child) {
  display: grid;
  min-height: 100%;
  place-items: center;
  text-align: center;
  font-size: 12px;
}

.chat-composer-source-picker__list {
  overscroll-behavior: contain;
  scroll-padding-top: 0.35rem;
  scroll-padding-bottom: 0.35rem;
}

.chat-composer-source-picker__row {
  &.is-active,
  &:focus-within {
    background: var(--buddy-state-hover);
  }

  &.is-checked {
    background: var(--buddy-accent-surface-subtle);
  }

  &.is-checked.is-active {
    outline: 1px solid var(--buddy-accent-border);
    outline-offset: -1px;
    background: var(--buddy-accent-surface);
  }
}

.chat-composer-source-picker:not(.has-keyboard) .chat-composer-source-picker__row:hover {
  background: var(--buddy-state-hover);
}

.chat-composer-source-picker__group {
  letter-spacing: 0;
}

.chat-composer-source-picker__group > span:first-child {
  flex: none;
}

.chat-composer-source-picker__copy {
  small {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--buddy-text-secondary);
    font-size: 0.67rem;
    line-height: 1.25;
  }
}

.chat-composer-source-picker__label {
  flex: 0 1 auto;
  font-size: 0.8rem;
  font-weight: 550;
  line-height: 1.25;
}

.chat-composer-source-picker__scope {
  font-family: var(--buddy-font-brand);
  font-size: 0.58rem;
  font-weight: 500;

  &.is-directory {
    color: var(--buddy-accent-text);
    background: var(--buddy-accent-surface-subtle);
    border-color: var(--buddy-accent-border);
  }

  &.is-space {
    color: var(--buddy-text-primary);
    background: var(--buddy-state-hover);
    border-color: var(--buddy-border-subtle);
  }

  &.is-global {
    color: var(--buddy-text-muted);
    background: transparent;
    border-color: var(--buddy-border-subtle);
  }
}

.chat-composer-source-picker__enter {
  &:not(:hover, :active) {
    background-color: color-mix(in srgb, var(--buddy-surface-raised) 65%, transparent);
  }

  &:hover > kbd {
    color: color-mix(in srgb, var(--buddy-accent-text) 80%, var(--buddy-text-secondary));
  }
}

.chat-composer-source-picker__check {
  width: 28px;
  height: 28px;
  opacity: 0.55;

  &[aria-pressed='true'] {
    color: var(--buddy-accent-text);
  }
}

.chat-composer-source-picker__row:is(:hover, .is-active) .chat-composer-source-picker__check,
.chat-composer-source-picker__check.is-visible {
  opacity: 1;
}
</style>
