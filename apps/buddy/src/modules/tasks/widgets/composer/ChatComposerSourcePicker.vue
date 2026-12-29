<script setup lang="ts">
import type { BuddyComposerDirectory } from '@buddy-shared/conversation/composerResource'
import type { MentionTab } from '../../model/composer/mentionTypeFilter'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import type { ChatComposerSessionScope, ChatPromptContextOption } from '@/modules/prompt-input'
import { composerReferencePath } from '@buddy-shared/conversation/composerReferencePath'
import { ArrowLeft20Regular, Chat20Regular, ChatMultiple20Regular, CheckboxChecked16Regular, CheckboxUnchecked16Regular, TextQuote20Regular } from '@vicons/fluent'
import { NButton, NSwitch } from 'naive-ui'
import { computed, shallowRef, useId, useTemplateRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { BuddyAvatar } from '@/modules/buddies/ui'
import { FileIcon, FolderIcon } from '@/shared/ui/file-icon'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import SkillIcon from '@/shared/ui/icon/SkillIcon.vue'
import { suggestionOptionKey } from '../../model/composer/composerMentionMultiSelect'
import ChatComposerDirectoryHeader from './ChatComposerDirectoryHeader.vue'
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
  deepSearch?: boolean
  sessionScope?: ChatComposerSessionScope
  hasMoreSessions?: boolean
  selectedKeys?: ReadonlySet<string>
  shortcutLabel?: string
  tab?: MentionTab
  filtered?: boolean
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
  toggleSelection: [option: ChatPromptContextOption]
  confirmSelection: []
  highlight: [index: number]
  navigate: [path: string]
  leaveSessions: []
  deepSearchChange: [value: boolean]
}>()

defineSlots<{
  header?: (props: { panelId: string }) => unknown
  extra?: () => unknown
}>()

const { t } = useBuddyI18n(() => props.language)
const panelId = useId()
const deepSearchLabelId = useId()
const list = useTemplateRef<HTMLElement>('list')
const visibleOptions = computed(() => props.options.filter(option => (
  (!props.filesOnly || option.kind === 'file') && (!props.filesOnly || option.source || option.resourceId)
)))
const categories = ['actors', 'current', 'space', 'external', 'history', 'artifact', 'sessions', '']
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
  return categories.map(category => ({ category, options: byCategory.get(category) ?? [] }))
})
const activePosition = computed(() => {
  const option = props.options[props.activeIndex]
  if (!option)
    return -1
  let offset = 0
  for (const group of groups.value) {
    if (group.category === (option.category ?? ''))
      return offset + group.options.indexOf(option)
    offset += group.options.length
  }
  return -1
})
const initialRows = 8
const rowLimit = shallowRef(initialRows)
watch([() => props.stale, () => props.tab, () => props.directory?.path, () => props.directory?.query], () => {
  rowLimit.value = Math.max(initialRows, activePosition.value + 1)
})
watch(activePosition, (position) => {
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
  const active = container?.querySelector<HTMLElement>('.is-active [role="option"]')
  if (!container || !active)
    return
  const offset = 6
  const top = active.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop
  if (top - offset < container.scrollTop)
    container.scrollTop = Math.max(0, top - offset)
  else if (top + active.offsetHeight + offset > container.scrollTop + container.clientHeight)
    container.scrollTop = top + active.offsetHeight + offset - container.clientHeight
}, { flush: 'post' })
const keyboardNavigation = computed(() => props.keyboardNavigation ?? props.activeIndex >= 0)
const canGoBack = computed(() => Boolean(props.sessionScope || (props.directory && composerParentDirectory(props.directory))))
const showShortcuts = computed(() => keyboardNavigation.value && (visibleOptions.value.length > 0 || canGoBack.value))
const selecting = computed(() => Boolean(props.selectedKeys?.size))
const toggleLabel = computed(() => `${t('desktop.chat.sourcePickerToggleSelect')} · ${props.shortcutLabel}`)
const selectionLabel = computed(() => t(visibleOptions.value.every(option => option.kind === 'file')
  ? 'desktop.chat.sourcePickerReference'
  : 'desktop.chat.sourcePickerChoose'))
function isOptionSelected(option: ChatPromptContextOption): boolean {
  return Boolean(props.selectedKeys?.has(suggestionOptionKey(option)))
}
const directoryCategory = computed(() => props.directory && composerReferencePath(props.directory.path, props.directory.workingDirectory) === props.directory.path ? 'external' : 'space')
const groupedOptions = computed(() => {
  const indices = new Map(props.options.map((option, index) => [option, index]))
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
      description: describeChatComposerSource(option, props.language, t, props.directory?.workingDirectory ?? root, props.directory?.path, props.deepSearch),
    }))
    offset += options.length
    return [{ category, root, directory, rows, remaining: options.length - rows.length }]
  })
})

function kindLabel(option: ChatPromptContextOption): string {
  return option.kind === 'skill' ? '$' : '/'
}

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

function select(option: ChatPromptContextOption) {
  if (selecting.value && option.kind === 'file')
    emit('toggleSelection', option)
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
  <div class="chat-composer-source-picker flex flex-col min-w-0 max-h-[min(18rem,_calc(100vh_-_10rem))] overflow-hidden border-1 border-solid border-border rounded-[0.55rem] bg-raised" :class="{ 'has-keyboard': keyboardNavigation, 'pt-[0.35rem]': !$slots.header }">
    <slot name="header" :panel-id="panelId" />
    <div v-if="sessionScope" class="chat-composer-source-picker__group flex items-baseline gap-[0.65rem] text-muted text-[0.62rem] font-600 pt-[0.35rem] pr-[0.4rem] pb-[0.15rem] pl-[0.4rem]">
      <NButton quaternary size="tiny" :aria-label="t('desktop.chat.sourcePickerBack')" @mousedown.prevent @click="emit('leaveSessions')">
        <template #icon>
          <DesktopIcon :component="ArrowLeft20Regular" />
        </template>
        {{ sessionScope.title }}
      </NButton>
    </div>
    <div :id="panelId" ref="list" class="chat-composer-source-picker__list min-h-0 overflow-y-auto pt-[0.15rem] pr-[0.35rem] pb-[0.35rem] pl-[0.35rem]" :role="tab ? 'tabpanel' : undefined" :aria-labelledby="tab ? `${panelId}-${tab}` : undefined" :inert="stale" :aria-busy="loading || directory?.scan === 'scanning'" @scroll.passive="showScrolledRows">
      <div role="listbox" :aria-label="accessibleLabel" :aria-multiselectable="selecting || undefined">
        <span v-if="loading && !directory && !visibleOptions.length" class="chat-composer-source-picker__empty block text-muted text-[0.7rem] py-[0.55rem] px-[0.4rem]">
          {{ loadingLabel }}
        </span>
        <template v-for="group in groupedOptions" :key="group.category">
          <ChatComposerDirectoryHeader v-if="group.directory" :directory="group.directory" :language="language" @navigate="emit('navigate', $event)" />
          <div v-else-if="group.category && (!tab || tab === 'all' || tab === 'files')" class="chat-composer-source-picker__group flex items-baseline gap-[0.65rem] text-muted text-[0.62rem] font-600 pt-[0.35rem] pr-[0.4rem] pb-[0.15rem] pl-[0.4rem]">
            <span>{{ groupLabel(group.category) }}</span>
            <span v-if="group.root" class="chat-composer-source-picker__root overflow-hidden text-muted font-400 text-ellipsis whitespace-nowrap">{{ group.root }}</span>
          </div>
          <span v-if="group.directory?.status === 'unavailable'" class="chat-composer-source-picker__empty block text-muted text-[0.7rem] py-[0.55rem] px-[0.4rem]">
            {{ t('desktop.chat.sourcePickerDirectoryUnavailable') }}
          </span>
          <span v-else-if="group.directory && (loading || group.directory.scan === 'scanning') && !visibleOptions.length" class="chat-composer-source-picker__empty block text-muted text-[0.7rem] py-[0.55rem] px-[0.4rem]">
            {{ loadingLabel }}
          </span>
          <span v-else-if="group.directory && !group.directory.scan && !loading && !group.rows.length && !group.remaining" class="chat-composer-source-picker__empty block text-muted text-[0.7rem] py-[0.55rem] px-[0.4rem]">
            {{ t(group.directory.query || filtered ? 'desktop.chat.sourcePickerNoMatches' : 'desktop.chat.sourcePickerDirectoryEmpty') }}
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
            @click="select(option)"
          >
            <button
              class="chat-composer-source-picker__option flex-1 min-w-0 min-h-[2.8rem] grid grid-cols-[1.4rem_minmax(0,_1fr)] items-center gap-[0.45rem] border-0 rounded-[0.35rem] bg-transparent text-strong cursor-pointer py-[0.35rem] px-[0.4rem] text-left ui-focus-ring"
              role="option"
              :aria-posinset="position" :aria-setsize="visibleOptions.length"
              :aria-selected="selecting ? isOptionSelected(option) : index === activeIndex"
              :title="option.kind === 'file' && option.path ? option.path : undefined"
              :tabindex="keyboardNavigation ? -1 : 0"
              type="button"
              @focus="highlight(index)"
            >
              <span
                class="chat-composer-source-picker__kind grid w-[1.35rem] h-[1.35rem] place-items-center rounded-micro bg-accent-surface text-accent-on-surface text-[0.75rem] font-700"
                :class="{
                  'is-file': option.kind === 'file',
                  'is-skill': option.kind === 'skill',
                  'is-session': option.kind === 'sessionGroup' || option.kind === 'sessionReference',
                  'is-actor': option.kind === 'actorReference',
                }"
              >
                <BuddyAvatar v-if="option.kind === 'actorReference'" :buddy-id="option.actorReference?.actorId" :src="option.avatar" class="w-[1.35rem] h-[1.35rem]" />
                <DesktopIcon v-else-if="option.kind === 'sessionGroup' && option.sessionScope?.spaceId === null" :component="ChatMultiple20Regular" :size="18" />
                <FolderIcon v-else-if="option.entryKind === 'directory' || option.kind === 'sessionGroup'" />
                <FileIcon v-else-if="option.kind === 'file'" :name="option.fileName ?? option.label" />
                <DesktopIcon v-else-if="option.kind === 'skill'" :component="SkillIcon" :size="14" />
                <DesktopIcon v-else-if="option.kind === 'sessionReference'" :component="Chat20Regular" :size="18" />
                <DesktopIcon v-else-if="option.kind === 'quoteReference'" :component="TextQuote20Regular" :size="18" />
                <template v-else>{{ kindLabel(option) }}</template>
              </span>
              <span class="chat-composer-source-picker__copy grid min-w-0 gap-[0.12rem]">
                <span class="flex items-center gap-[0.35rem] min-w-0">
                  <strong class="chat-composer-source-picker__label overflow-hidden text-ellipsis whitespace-nowrap text-[0.76rem] font-550 leading-[1.25]">{{ option.label }}</strong>
                  <span
                    v-if="option.skillScope"
                    class="chat-composer-source-picker__scope flex-none inline-flex items-center py-[0.04rem] px-[0.28rem] rounded-micro leading-[1.3] border-1 border-solid border-border"
                    :class="`is-${option.skillScope}`"
                  >
                    {{ option.skillPlugin ? t('desktop.skills.pluginSource', { name: option.skillPlugin.extensionName }) : skillScopeLabel(option.skillScope) }}
                  </span>
                </span>
                <small v-if="description">{{ description }}</small>
              </span>
            </button>
            <button
              v-if="selectedKeys && option.kind === 'file'"
              class="chat-composer-source-picker__check grid place-items-center flex-none rounded-micro border-0 bg-transparent text-muted hover:text-strong cursor-pointer"
              type="button" tabindex="-1" :aria-pressed="isOptionSelected(option)" :class="{ 'is-visible': selecting }"
              :title="toggleLabel" :aria-label="`${toggleLabel} · ${option.label}`"
              @click.stop="emit('toggleSelection', option)"
            >
              <DesktopIcon :component="isOptionSelected(option) ? CheckboxChecked16Regular : CheckboxUnchecked16Regular" :size="16" />
            </button>
            <div v-if="keyboardNavigation && !selecting" class="chat-composer-source-picker__actions flex flex-none items-center gap-[0.65rem] invisible pr-2 text-muted text-[0.62rem] whitespace-nowrap">
              <NButton
                v-if="(option.entryKind === 'directory' && option.path) || option.kind === 'sessionGroup'"
                class="chat-composer-source-picker__enter"
                quaternary
                size="tiny"
                :tabindex="-1"
                @click.stop="emit('enterDirectory', option)"
              >
                <kbd>Tab</kbd><span>{{ t('desktop.chat.sourcePickerEnterDirectory') }}</span>
              </NButton>
              <span class="chat-composer-source-picker__confirm"><kbd>↵</kbd><span>{{ selectionLabel }}</span></span>
            </div>
          </div>
          <div v-if="group.remaining" aria-hidden="true" :style="{ height: `${group.remaining * 2.8}rem` }" />
          <span v-if="group.directory?.scan === 'limited' || group.directory?.hasMore || (group.category === 'sessions' && hasMoreSessions)" class="chat-composer-source-picker__empty block text-muted text-[0.7rem] py-[0.55rem] px-[0.4rem]">
            {{ t('desktop.chat.sourcePickerMoreResults') }}
          </span>
        </template>
        <span v-if="!loading && !visibleOptions.length && !directory" class="chat-composer-source-picker__empty block text-muted text-[0.7rem] py-[0.55rem] px-[0.4rem]">
          {{ emptyLabel }}
        </span>
      </div>
    </div>
    <div v-if="showShortcuts || directory || $slots.extra" class="chat-composer-source-picker__footer flex flex-none flex-wrap items-center justify-between border-t-1 border-t-solid border-t-border py-[0.35rem] px-[0.65rem] text-muted text-[0.65rem]" @mousedown.prevent>
      <div v-if="showShortcuts" class="chat-composer-source-picker__shortcuts inline-flex flex-wrap items-center">
        <template v-if="selecting">
          <button class="chat-composer-source-picker__confirm text-accent-text bg-transparent border-0 p-0 cursor-pointer font-[inherit]" type="button" tabindex="-1" @click="emit('confirmSelection')">
            <kbd>Enter</kbd>{{ t('desktop.chat.mentionConfirm', { count: selectedKeys?.size ?? 0 }) }}
          </button>
          <span><kbd>Shift</kbd><kbd>↑↓</kbd>{{ t('desktop.chat.sourcePickerRangeSelect') }}</span>
        </template>
        <template v-else>
          <span v-if="visibleOptions.length"><kbd>↑ ↓</kbd>{{ t('desktop.chat.sourcePickerNavigate') }}</span>
          <span v-if="canGoBack"><kbd>Alt</kbd><kbd>←</kbd>{{ t('desktop.chat.sourcePickerBack') }}</span>
          <span v-if="!tab"><kbd>Esc</kbd>{{ t('desktop.chat.sourcePickerClose') }}</span>
        </template>
      </div>
      <div v-if="directory || $slots.extra" class="inline-flex items-center gap-[0.65rem] ml-auto">
        <span v-if="directory" class="chat-composer-source-picker__deep-search inline-flex items-center gap-[0.4rem] ml-auto cursor-pointer whitespace-nowrap">
          <NButton :id="deepSearchLabelId" text :tabindex="-1" @click="emit('deepSearchChange', !deepSearch)">
            {{ t('desktop.chat.sourcePickerDeepSearch') }}
          </NButton>
          <NSwitch :aria-labelledby="deepSearchLabelId" :value="deepSearch" size="small" @update:value="emit('deepSearchChange', $event)" />
        </span>
        <slot name="extra" />
      </div>
    </div>
  </div>
</template>

<style scoped lang="scss">
.chat-composer-source-picker {
  container-type: inline-size;
  box-shadow: none;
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
    outline: 1px solid var(--buddy-accent-border);
    outline-offset: -1px;
    background: var(--buddy-accent-surface-subtle);
  }

  &.is-checked.is-active {
    background: var(--buddy-state-hover);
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

.chat-composer-source-picker__kind {
  &.is-file,
  &.is-actor,
  &.is-session {
    background: transparent;
  }

  &.is-skill {
    background: var(--buddy-accent-surface-subtle);
    color: var(--buddy-accent-text);
    border: 1px solid var(--buddy-accent-border);
  }

  :deep(.buddy-file-icon),
  :deep(.buddy-folder-icon) {
    width: 1.2rem;
    height: 1.2rem;
  }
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

.chat-composer-source-picker__check {
  width: 26px;
  height: 26px;
  visibility: hidden;

  &[aria-pressed='true'] { color: var(--buddy-accent-text); }
}

.chat-composer-source-picker__row:hover .chat-composer-source-picker__check,
.chat-composer-source-picker__check.is-visible,
.chat-composer-source-picker__row.is-active .chat-composer-source-picker__actions {
  visibility: visible;
}

.chat-composer-source-picker__enter :deep(.n-button__content),
.chat-composer-source-picker__confirm,
.chat-composer-source-picker__shortcuts > span {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
}

.chat-composer-source-picker__enter {
  font-size: 0.62rem;
}

.chat-composer-source-picker__footer {
  gap: 0.4rem 0.9rem;
}

.chat-composer-source-picker__shortcuts {
  gap: 0.4rem 0.9rem;
}

.chat-composer-source-picker kbd {
  border: 1px solid var(--buddy-border-subtle);
  border-radius: 0.2rem;
  padding: 0 0.2rem;
  font: inherit;
  line-height: 1.4;
}

.chat-composer-source-picker__deep-search {
  :deep(.n-button) {
    color: inherit;
    font-size: inherit;
  }
}

@container (max-width: 22rem) {
  .chat-composer-source-picker__confirm > span {
    display: none;
  }

  .chat-composer-source-picker__actions {
    gap: 0.25rem;
  }
}
</style>
