import type { Editor } from '@tiptap/core'
import type { Ref } from 'vue'
import type { MentionEntryKindFilter, MentionTab } from '../../model/composer/mentionTypeFilter'
import type { ChatComposerSessionScope, ChatComposerTrigger } from '@/modules/prompt-input'
import { DEFAULT_COMPOSER_MENTION_NEXT_TAB_SHORTCUT, DEFAULT_COMPOSER_MENTION_PREVIOUS_TAB_SHORTCUT } from '@buddy-shared/shortcuts/composerMentionShortcut'
import { matchesKeybinding } from '@buddy-shared/shortcuts/keybinding'
import { computed, shallowRef, watch } from 'vue'
import { mentionTabs, parseMentionTypeFilter } from '../../model/composer/mentionTypeFilter'

interface MentionPickerOptions {
  trigger: Readonly<Ref<ChatComposerTrigger | null>>
  sessionScope: Ref<ChatComposerSessionScope | undefined>
  mentionPreviousTabShortcut?: Readonly<Ref<string>>
  mentionNextTabShortcut?: Readonly<Ref<string>>
  mentionPlatform?: Readonly<Ref<string>>
  getEditor: () => Editor | undefined
  resetNavigation: () => void
  reload: (query: string) => void
}

export function useComposerMentionPicker(options: MentionPickerOptions) {
  const tab = shallowRef<MentionTab>('all')
  const filter = shallowRef<MentionEntryKindFilter>()
  const editingResourceId = shallowRef<string>()
  const isReediting = computed(() => Boolean(editingResourceId.value))
  const query = computed<ReturnType<typeof parseMentionTypeFilter>>(() => {
    const trigger = options.trigger.value
    if (trigger?.kind !== 'mention')
      return { filterQuery: '' }
    if (trigger.rawQuery || isReediting.value || options.sessionScope.value)
      return { filterQuery: trigger.query }
    return parseMentionTypeFilter(trigger.query)
  })
  const mentionTab = computed<MentionTab>(() => {
    if (options.sessionScope.value)
      return 'sessions'
    return query.value.entryKind || isReediting.value ? 'files' : tab.value
  })
  const mentionFilter = computed(() => mentionTab.value === 'files' ? query.value.entryKind ?? filter.value : undefined)

  watch(options.trigger, (current) => {
    if (current?.kind !== 'mention') {
      tab.value = 'all'
      filter.value = undefined
    }
  }, { flush: 'sync' })

  function choose(next: MentionTab, kind?: MentionEntryKindFilter) {
    const trigger = options.trigger.value
    if (trigger?.kind !== 'mention' || isReediting.value)
      return
    const previous = mentionFilter.value
    const previousTab = mentionTab.value
    const prefixLength = trigger.query.length - query.value.filterQuery.length
    options.sessionScope.value = undefined
    tab.value = next
    filter.value = kind
    options.resetNavigation()
    if (prefixLength) {
      const editor = options.getEditor()
      if (editor) {
        const from = editor.state.selection.from - trigger.query.length
        editor.commands.deleteRange({ from, to: from + prefixLength })
      }
    }
    else if (previous !== kind || previousTab !== next) {
      options.reload(trigger.query)
    }
  }

  function setMentionTab(next: MentionTab) {
    if (next !== mentionTab.value)
      choose(next)
  }

  function setMentionFilter(kind?: MentionEntryKindFilter) {
    if (kind !== mentionFilter.value)
      choose('files', kind)
  }

  function switchTab(event: KeyboardEvent) {
    if (options.trigger.value?.kind !== 'mention' || isReediting.value)
      return false
    const platform = options.mentionPlatform?.value ?? 'linux'
    const previous = options.mentionPreviousTabShortcut?.value ?? DEFAULT_COMPOSER_MENTION_PREVIOUS_TAB_SHORTCUT
    const next = options.mentionNextTabShortcut?.value ?? DEFAULT_COMPOSER_MENTION_NEXT_TAB_SHORTCUT
    const delta = matchesKeybinding(event, previous, platform) ? -1 : matchesKeybinding(event, next, platform) ? 1 : 0
    if (!delta)
      return false
    const index = mentionTabs.indexOf(mentionTab.value)
    setMentionTab(mentionTabs[(index + delta + mentionTabs.length) % mentionTabs.length]!)
    return true
  }

  return { query, mentionTab, mentionFilter, setMentionTab, setMentionFilter, editingResourceId, isReediting, switchTab }
}
