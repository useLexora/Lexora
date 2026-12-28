<script setup lang="ts">
import type { MentionEntryKindFilter, MentionTab } from '../../model/composer/mentionTypeFilter'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import type { ChatComposerContextOptions, ChatComposerSessionScope, ChatComposerTrigger, ChatPromptContextOption } from '@/modules/prompt-input'
import { NButton } from 'naive-ui'
import { computed, shallowRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import ChatComposerSourcePicker from './ChatComposerSourcePicker.vue'
import ComposerMentionTabs from './ComposerMentionTabs.vue'

const props = defineProps<{
  language: BuddyLocale
  trigger: ChatComposerTrigger | null
  contextOptions: ChatComposerContextOptions
  suggestionOptions: readonly ChatPromptContextOption[]
  loading: boolean
  contextLoadFailed: boolean
  deepSearch: boolean
  sessionScope?: ChatComposerSessionScope
  canManageSkills: boolean
  selectedKeys: ReadonlySet<string>
  shortcutLabel: string
  mentionTab: MentionTab
  mentionFilter?: MentionEntryKindFilter
  reediting: boolean
}>()
const emit = defineEmits<{
  select: [option: ChatPromptContextOption, action?: 'complete' | 'select']
  navigate: [path: string]
  leaveSessions: []
  deepSearchChange: [value: boolean]
  manageSkills: []
  changeTab: [tab: MentionTab]
  changeFilter: [kind?: MentionEntryKindFilter]
  toggleSelection: [option: ChatPromptContextOption]
  confirmSelection: []
}>()
const activeIndex = defineModel<number>('activeIndex', { required: true })
const { t } = useBuddyI18n(() => props.language)
const showTabs = computed(() => props.trigger?.kind === 'mention' && !props.sessionScope && !props.reediting)
const showFiles = computed(() => props.trigger?.kind === 'mention' && !props.sessionScope && (props.mentionTab === 'all' || props.mentionTab === 'files'))
const pending = computed(() => showFiles.value && !props.suggestionOptions.length
  && (props.loading || props.contextOptions.directory?.scan === 'scanning'))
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

const view = computed<Pick<ChatComposerContextOptions, 'directory'> & { options: readonly ChatPromptContextOption[] } | undefined>((previous) => {
  if (pending.value && !showLoading.value)
    return previous?.directory ? previous : { options: [] }
  return {
    directory: showFiles.value ? props.contextOptions.directory : undefined,
    options: props.suggestionOptions,
  }
})

const suggestionEmptyLabel = computed(() => {
  if (props.contextLoadFailed)
    return t('desktop.chat.sourcePickerLoadFailed')
  if (props.trigger?.kind === 'mention')
    return t(props.trigger.query ? 'desktop.chat.sourcePickerNoMatches' : 'desktop.chat.sourcePickerNoReferences')
  if (props.trigger?.kind === 'skill')
    return t(props.trigger.query ? 'desktop.chat.sourcePickerNoMatches' : 'desktop.chat.sourcePickerNoSkills')
  return t('desktop.chat.sourcePickerNoMatches')
})
</script>

<template>
  <ChatComposerSourcePicker
    v-if="view"
    :active-index="activeIndex"
    keyboard-navigation
    :accessible-label="t('desktop.chat.sourcePickerSuggestions')"
    :empty-label="suggestionEmptyLabel"
    :language="language"
    :loading="loading"
    :stale="pending && !showLoading"
    :loading-label="t('desktop.chat.loadingContext')"
    :options="view.options"
    :directory="view.directory"
    :deep-search="deepSearch"
    :session-scope="sessionScope"
    :has-more-sessions="contextOptions.hasMoreSessions"
    :selected-keys="trigger?.kind === 'mention' ? selectedKeys : undefined"
    :shortcut-label="shortcutLabel" :tab="showTabs ? mentionTab : undefined" :filtered="Boolean(mentionFilter)"
    @toggle-selection="emit('toggleSelection', $event)" @confirm-selection="emit('confirmSelection')"
    @leave-sessions="emit('leaveSessions')"
    @deep-search-change="emit('deepSearchChange', $event)"
    @navigate="emit('navigate', $event)"
    @highlight="activeIndex = $event"
    @enter-directory="emit('select', $event, 'complete')"
    @select="emit('select', $event)"
  >
    <template v-if="showTabs" #header="{ panelId }">
      <ComposerMentionTabs
        :panel-id="panelId" :language="language" :tab="mentionTab" :filter="mentionFilter"
        @change-tab="emit('changeTab', $event)" @change-filter="emit('changeFilter', $event)"
      />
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
