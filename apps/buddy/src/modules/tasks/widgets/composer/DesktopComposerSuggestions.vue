<script setup lang="ts">
import type { MentionSelection } from '../../model/composer/composerMentionMultiSelect'
import type { MentionEntryKindFilter, MentionTab } from '../../model/composer/mentionTypeFilter'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import type { ChatComposerContextOptions, ChatComposerSessionScope, ChatComposerTrigger, ChatPromptContextOption } from '@/modules/prompt-input'
import { Dismiss16Regular, Edit16Regular } from '@vicons/fluent'
import { NButton, NSpin } from 'naive-ui'
import { computed, shallowRef, useTemplateRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import { isFileTab } from '../../model/composer/mentionTypeFilter'
import ChatComposerSourcePicker from './ChatComposerSourcePicker.vue'
import ComposerMentionTabs from './ComposerMentionTabs.vue'

const props = defineProps<{
  language: BuddyLocale
  trigger: ChatComposerTrigger | null
  contextOptions: ChatComposerContextOptions
  suggestionOptions: readonly ChatPromptContextOption[]
  loading: boolean
  contextLoadFailed: boolean
  browserNotice?: string
  deepSearch: boolean
  sessionScope?: ChatComposerSessionScope
  canManageSkills: boolean
  selectedMentions: MentionSelection
  sessionLimitReached: boolean
  shortcutLabel: string
  mentionTab: MentionTab
  mentionFilter?: MentionEntryKindFilter
  previousTabShortcut?: string
  nextTabShortcut?: string
  platform?: string
  tabSwitchLabel?: string
  backShortcutLabel?: string
  reediting: boolean
  editingPending: boolean
  selectionSlow: boolean
  visitedDirectories: ReadonlySet<string>
}>()
const emit = defineEmits<{
  editPath: [value: string]
  editKeydown: [event: KeyboardEvent]
  cancelEdit: [focus: boolean]
  select: [option: ChatPromptContextOption, action?: 'complete' | 'select']
  navigate: [path?: string]
  leaveSessions: []
  deepSearchChange: [value: boolean]
  manageSkills: []
  changeTab: [tab: MentionTab]
  changeFilter: [kind?: MentionEntryKindFilter]
  toggleSelection: [option: ChatPromptContextOption, range?: boolean]
  confirmSelection: []
  clearSelection: []
}>()
const activeIndex = defineModel<number>('activeIndex', { required: true })
const { t } = useBuddyI18n(() => props.language)
const pathInput = useTemplateRef<HTMLInputElement>('pathInput')
const editPath = computed({
  get: () => props.trigger?.query ?? '',
  set: (value: string) => emit('editPath', value),
})
watch(pathInput, input => input?.focus({ preventScroll: true }), { flush: 'post' })
watch(() => props.trigger && pathInput.value, (input) => {
  if (!input)
    return
  const path = input.value.replace(/[\\/]+$/u, '')
  input.setSelectionRange(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1, input.value.length)
}, { flush: 'post' })
const showTabs = computed(() => props.trigger?.kind === 'mention' && !props.reediting)
const directory = computed(() => props.trigger?.kind === 'mention' && !props.sessionScope && isFileTab(props.mentionTab) ? props.contextOptions.directory : undefined)
const pending = computed(() => props.trigger?.kind === 'mention' && !props.suggestionOptions.length
  && (props.loading || directory.value?.scan === 'scanning'))
const showLoading = shallowRef(false)
watch(pending, (waiting, _, onCleanup) => {
  showLoading.value = false
  if (waiting) {
    const timer = setTimeout(() => {
      showLoading.value = true
    }, 90)
    onCleanup(() => clearTimeout(timer))
  }
}, { immediate: true })

const stale = computed(() => pending.value && !showLoading.value)
const view = computed<{ tab: MentionTab, path?: string, options: readonly ChatPromptContextOption[] }>((previous) => {
  const path = directory.value?.path
  if (stale.value && path && previous?.path === path && previous.tab === props.mentionTab)
    return previous
  return { tab: props.mentionTab, path, options: props.suggestionOptions }
})

const suggestionEmptyLabel = computed(() => {
  if (props.contextLoadFailed)
    return t('desktop.chat.sourcePickerLoadFailed')
  if (props.trigger?.kind === 'mention') {
    if (props.mentionTab === 'pages')
      return t(props.selectedMentions.size ? 'desktop.chat.browserFinishSelection' : 'desktop.chat.mentionEmpty.pages')
    if (props.trigger.query || props.mentionFilter)
      return t('desktop.chat.sourcePickerNoMatches')
    if (props.mentionTab !== 'all')
      return t(`desktop.chat.mentionEmpty.${props.mentionTab}`)
    return t('desktop.chat.sourcePickerNoReferences')
  }
  if (props.trigger?.kind === 'skill')
    return t(props.trigger.query ? 'desktop.chat.sourcePickerNoMatches' : 'desktop.chat.sourcePickerNoSkills')
  return t('desktop.chat.sourcePickerNoMatches')
})
</script>

<template>
  <ChatComposerSourcePicker
    :active-index="activeIndex"
    keyboard-navigation
    :accessible-label="t('desktop.chat.sourcePickerSuggestions')"
    :empty-label="suggestionEmptyLabel"
    :language="language"
    :loading="loading"
    :stale="stale || editingPending" :reediting="reediting"
    :loading-label="t('desktop.chat.loadingContext')"
    :options="view.options"
    :directory="directory" :visited-directories="visitedDirectories"
    :deep-search="deepSearch"
    :session-scope="sessionScope"
    :has-more-sessions="contextOptions.hasMoreSessions"
    :selected-mentions="reediting || trigger?.kind === 'mention' ? selectedMentions : undefined"
    :shortcut-label="shortcutLabel" :tab="showTabs ? mentionTab : undefined" :filtered="Boolean(mentionFilter)"
    :tab-switch-label="tabSwitchLabel"
    :back-shortcut-label="backShortcutLabel"
    @toggle-selection="(option, range) => emit('toggleSelection', option, range)"
    @confirm-selection="emit('confirmSelection')" @clear-selection="emit('clearSelection')"
    @leave-sessions="emit('leaveSessions')"
    @deep-search-change="emit('deepSearchChange', $event)"
    @navigate="emit('navigate', $event)"
    @highlight="activeIndex = $event"
    @enter-directory="emit('select', $event, 'complete')"
    @select="emit('select', $event)"
  >
    <template v-if="reediting || showTabs" #header="{ panelId }">
      <div v-if="reediting" class="flex flex-none items-center gap-2 h-11 px-2 border-b-1 border-b-solid border-b-border" @mousedown.self.prevent>
        <label class="relative flex flex-1 min-w-0 items-center gap-2 pl-1 text-muted text-xs" @mousedown.self.prevent>
          <span class="reference-edit-label flex-none" :title="t('desktop.chat.editReference')" @mousedown.prevent>
            <span>{{ t('desktop.chat.editReference') }}</span>
            <DesktopIcon class="reference-edit-icon" :component="Edit16Regular" :size="16" />
          </span>
          <input
            ref="pathInput" v-model="editPath" :aria-label="t('desktop.chat.editReference')" type="text" autocomplete="off" :spellcheck="false" :readonly="!trigger || editingPending"
            :aria-controls="panelId" :aria-busy="!trigger || editingPending" aria-autocomplete="list"
            class="flex-1 min-w-0 h-7 box-border rounded-micro pl-2 pr-7 border-1 border-solid border-border focus:border-focus outline-none bg-composer text-composer-fg text-xs font-mono"
            @keydown.stop="emit('editKeydown', $event)" @blur="emit('cancelEdit', false)"
          >
          <span v-if="selectionSlow" class="absolute right-2 flex pointer-events-none" role="status" :aria-label="t('desktop.chat.mentionPending')"><NSpin :size="14" /></span>
        </label>
        <NButton quaternary size="tiny" :tabindex="-1" :aria-label="t('common.cancel')" @mousedown.prevent @click="emit('cancelEdit', true)">
          <template #icon>
            <DesktopIcon :component="Dismiss16Regular" />
          </template>
        </NButton>
      </div>
      <ComposerMentionTabs
        v-else :panel-id="panelId" :language="language" :tab="mentionTab" :filter="mentionFilter"
        :previous-tab-shortcut="previousTabShortcut" :next-tab-shortcut="nextTabShortcut" :platform="platform"
        @change-tab="emit('changeTab', $event)" @change-filter="emit('changeFilter', $event)"
      />
    </template>
    <template v-if="sessionLimitReached || browserNotice" #notice>
      <div role="status" class="flex-none px-3 py-1 text-xs" :class="sessionLimitReached ? 'text-danger' : 'text-muted'" @mousedown.prevent>
        {{ browserNotice || t('desktop.chat.mentionSessionLimit') }}
      </div>
    </template>
    <template v-if="trigger?.kind === 'skill' && canManageSkills" #extra>
      <NButton
        class="text-[0.6rem] text-muted hover:text-accent-text"
        quaternary
        size="tiny"
        @mousedown.prevent
        @click="emit('manageSkills')"
      >
        {{ t('desktop.skills.manage') }}
      </NButton>
    </template>
  </ChatComposerSourcePicker>
</template>

<style scoped lang="scss">
.reference-edit-label .reference-edit-icon {
  display: none;
}

@container (max-width: 22rem) {
  .reference-edit-label > span:not(.reference-edit-icon) { display: none; }
  .reference-edit-label .reference-edit-icon { display: flex; }
}
</style>
