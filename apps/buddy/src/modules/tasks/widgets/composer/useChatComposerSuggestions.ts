import type { UseChatComposerOptions } from './typing'
import type { ChatComposerContextOptions, ChatComposerSessionScope, ChatComposerTrigger, ChatPromptContextOption } from '@/modules/prompt-input'
import { BUDDY_CHAT_COMMANDS } from '@buddy-shared/conversation/buddyChatCommands'
import { buddyInputMaterialKey, getBuddyInputMaterials } from '@buddy-shared/conversation/buddyInputMaterial'
import { computed, onScopeDispose, shallowRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { chatComposerDocumentToUserContent, createChatComposerSourceOptions, createChatComposerSuggestions, getChatComposerResourceIds, shouldSubmitChatComposerKey } from '@/modules/prompt-input'
import { useWorkbenchCommands } from '@/shared/ui/contributions/workbenchCommands'
import { COMPOSER_AT_KEYBOARD_ENHANCED, shouldSelectFileWithSpace } from '../../model/composer/composerAtKeyboard'
import { workspaceReferenceOf } from '../../model/composer/composerFileInput'
import {
  isMentionMultiSelectOption,
  rangeSuggestionKeys,
  selectedMentionFileOptions,
  shouldRangeSelectMention,
  shouldToggleMentionMultiSelect,
  suggestionOptionKey,
  toggleSuggestionKey,
} from '../../model/composer/composerMentionMultiSelect'
import { filterOptionsByMentionEntryKind, parseMentionTypeFilter } from '../../model/composer/mentionTypeFilter'
import { inputMaterialLabel } from '../../model/materials/inputMaterialView'

function directoryPrefix(query: string) {
  return query.slice(0, Math.max(query.lastIndexOf('/'), query.lastIndexOf('\\')) + 1)
}

export function useChatComposerSuggestions(
  options: Pick<UseChatComposerOptions, 'composerContent' | 'deepSearch' | 'draftId' | 'editorKey' | 'isLinuxWorkspace' | 'language' | 'loadContextOptions' | 'mentionMultiSelectShortcut' | 'resources'>,
  onSelect: (option: ChatPromptContextOption | undefined, action?: 'complete' | 'select') => void,
  getImageLabel: (resourceId: string) => string | undefined,
  onSelectMany?: (options: ChatPromptContextOption[]) => void,
) {
  const commands = useWorkbenchCommands()
  const { t } = useBuddyI18n(options.language)
  const contextOptions = shallowRef<ChatComposerContextOptions>({ files: [], skills: [] })
  const activeTrigger = shallowRef<ChatComposerTrigger | null>(null)
  const activeSuggestionIndex = shallowRef(0)
  const selectedSuggestionKeys = shallowRef(new Set<string>())
  const multiSelectAnchor = shallowRef<number | null>(null)
  const isLoadingContext = shallowRef(false)
  const contextLoadFailed = shallowRef(false)
  let refreshTimer: ReturnType<typeof setTimeout> | undefined
  const sessionScope = shallowRef<ChatComposerSessionScope>()
  let contextRequestId = 0
  let loadedSkillDraftId: string | null = null

  function clearMultiSelect() {
    selectedSuggestionKeys.value = new Set()
    multiSelectAnchor.value = null
  }

  const fileQuery = shallowRef('')
  const mentionEntryKind = computed(() => {
    const trigger = activeTrigger.value
    return trigger?.kind === 'mention' ? parseMentionTypeFilter(trigger.query).entryKind : undefined
  })
  const currentOptions = computed<ChatPromptContextOption[]>(() => {
    const resources = new Map(options.resources.value.map(({ resource }) => [resource.resourceId, resource]))
    return getChatComposerResourceIds(options.composerContent.value).flatMap((id) => {
      const resource = resources.get(id)
      const reference = resource && workspaceReferenceOf(resource)
      return resource?.draftId === options.draftId.value && resource.state === 'ready'
        ? [{
            category: 'current',
            description: reference?.path ?? (options.isLinuxWorkspace?.value ? null : resource.localReference?.path ?? resource.sourcePath ?? null),
            entryKind: resource.kind === 'directory' ? 'directory' : 'file',
            fileName: resource.name,
            fileMetadata: { mimeType: resource.mimeType, sizeBytes: resource.sizeBytes, nameSource: resource.nameSource },
            kind: 'file',
            label: getImageLabel(resource.resourceId) ?? resource.name,
            path: reference?.path ?? (options.isLinuxWorkspace?.value ? null : resource.localReference?.path ?? null),
            resourceId: resource.resourceId,
            value: resource.resourceId,
          }]
        : []
    })
  })
  const sourceOptions = computed(() => {
    if (sessionScope.value)
      return []
    const files = [
      ...createChatComposerSourceOptions(currentOptions.value, fileQuery.value),
      ...createChatComposerSourceOptions(contextOptions.value.files),
    ]
    return filterOptionsByMentionEntryKind(files, mentionEntryKind.value)
  })
  const quoteOptions = computed<ChatPromptContextOption[]>(() => getBuddyInputMaterials(chatComposerDocumentToUserContent(options.composerContent.value)).flatMap((material) => {
    if (material.kind !== 'message_quote' && material.kind !== 'resource_quote')
      return []
    return [{
      kind: 'quoteReference',
      category: 'current',
      label: inputMaterialLabel(material, options.language.value),
      description: material.quote.text,
      path: null,
      value: buddyInputMaterialKey(material),
      quoteReference: { type: 'quote_ref', quoteKind: material.kind === 'message_quote' ? 'message' : 'resource', quoteId: material.id },
    }]
  }))
  const builtinCommandIds = new Set(BUDDY_CHAT_COMMANDS.flatMap(command => command.kind === 'action' && command.action === 'workbench' ? [command.commandId] : []))
  const commandOptions = computed<ChatPromptContextOption[]>(() => (commands?.entries.value ?? []).filter(command => !builtinCommandIds.has(command.id)).map((command) => {
    const origin = command.origin
    const repeated = origin && commands?.entries.value.some(other => other.id !== command.id && other.name === command.name && other.origin?.name === origin.name && (other.origin.author || '') === (origin.author || ''))
    const identity = origin ? [origin.name, origin.author || (options.language.value === 'en-US' ? 'Unsigned' : '未署名'), origin.version, ...(repeated ? [origin.source ? new URL(origin.source).host : (options.language.value === 'en-US' ? 'Local' : '本地'), origin.id] : [])] : []
    return { commandId: command.id, description: [...identity, command.description ?? command.title].join(' · '), kind: 'slashCommand', label: `/${command.name}`, value: `/${command.name}`, path: null }
  }))
  const suggestions = computed(() => {
    const trigger = activeTrigger.value
    const mentionTrigger = trigger?.kind === 'mention'
      ? { ...trigger, query: parseMentionTypeFilter(trigger.query).filterQuery }
      : trigger
    return createChatComposerSuggestions(mentionTrigger, {
      ...contextOptions.value,
      files: [...sourceOptions.value, ...(sessionScope.value ? [] : quoteOptions.value)],
      commands: commandOptions.value,
    }, key => t(key))
  })
  const needsCommandChoice = computed(() => activeTrigger.value?.kind === 'slash' && suggestions.value.filter(({ option }) => option.value === `/${activeTrigger.value?.query}`).length > 1)

  function invalidateQuery() {
    clearTimeout(refreshTimer)
    contextRequestId += 1
    isLoadingContext.value = false
  }

  watch(activeTrigger, (trigger, previous) => {
    if (trigger?.kind === 'mention' && previous?.kind === 'mention' && trigger.query === previous.query)
      return
    clearMultiSelect()
    activeSuggestionIndex.value = needsCommandChoice.value ? -1 : 0
    if (trigger?.kind !== 'mention')
      sessionScope.value = undefined
    if (!trigger || trigger.kind === 'slash') {
      loadedSkillDraftId = null
      invalidateQuery()
      return
    }
    const draftId = options.draftId.value
    const reusesSkillCatalog = trigger.kind === 'skill' && loadedSkillDraftId === draftId
    if (reusesSkillCatalog && !contextLoadFailed.value)
      return
    loadedSkillDraftId = trigger.kind === 'skill' ? draftId : null
    void loadContextOptions(trigger.kind === 'mention' ? trigger.query : null)
  }, { flush: 'sync' })
  watch(needsCommandChoice, (required) => {
    if (required)
      activeSuggestionIndex.value = -1
  }, { flush: 'sync' })
  watch([options.draftId, options.editorKey], () => {
    activeTrigger.value = null
    contextOptions.value = { files: [], skills: [] }
    loadedSkillDraftId = null
    invalidateQuery()
  }, { flush: 'sync' })
  onScopeDispose(invalidateQuery)

  async function loadContextOptions(query: string | null): Promise<void> {
    clearTimeout(refreshTimer)
    const requestId = ++contextRequestId
    const searchQuery = query === null ? null : parseMentionTypeFilter(query).filterQuery
    const directory = searchQuery !== null && !sessionScope.value && directoryPrefix(searchQuery) === directoryPrefix(fileQuery.value)
      ? contextOptions.value.directory
      : undefined
    fileQuery.value = searchQuery ?? ''
    isLoadingContext.value = true
    contextLoadFailed.value = false
    contextOptions.value = { files: [], skills: [], directory }
    try {
      const deep = activeTrigger.value?.kind === 'mention' && options.deepSearch.value
      const context = await options.loadContextOptions(searchQuery, deep, sessionScope.value)
      if (requestId === contextRequestId)
        applyContext(context, requestId)
    }
    catch {
      if (requestId === contextRequestId) {
        contextLoadFailed.value = true
        contextOptions.value = { files: [], skills: [] }
      }
    }
    finally {
      if (requestId === contextRequestId)
        isLoadingContext.value = false
    }
  }

  function applyContext(context: ChatComposerContextOptions, requestId: number) {
    const highlighted = activeSuggestionIndex.value > 0 ? suggestions.value[activeSuggestionIndex.value]?.option : undefined
    contextOptions.value = context
    if (highlighted)
      activeSuggestionIndex.value = Math.max(0, suggestions.value.findIndex(({ option }) => option.kind === highlighted.kind && option.value === highlighted.value))
    const refresh = context.refreshDirectory
    if (!refresh)
      return
    refreshTimer = setTimeout(async () => {
      try {
        const next = await refresh()
        if (requestId === contextRequestId)
          applyContext(next, requestId)
      }
      catch {
        if (requestId === contextRequestId) {
          contextLoadFailed.value = true
          contextOptions.value = { files: [], skills: [] }
        }
      }
    }, 65)
  }

  watch(options.deepSearch, () => {
    const trigger = activeTrigger.value
    if (trigger?.kind !== 'mention' || !trigger.query || sessionScope.value)
      return
    activeSuggestionIndex.value = 0
    void loadContextOptions(trigger.query)
  }, { flush: 'sync' })

  function handleKeydown(event: KeyboardEvent): boolean {
    if (shouldToggleMentionMultiSelect(event, { shortcut: options.mentionMultiSelectShortcut?.value }) && activeTrigger.value?.kind === 'mention' && suggestions.value.length) {
      const option = activeSuggestionIndex.value >= 0
        ? suggestions.value[activeSuggestionIndex.value]?.option
        : undefined
      if (isMentionMultiSelectOption(option)) {
        event.preventDefault()
        selectedSuggestionKeys.value = toggleSuggestionKey(selectedSuggestionKeys.value, suggestionOptionKey(option))
        multiSelectAnchor.value = activeSuggestionIndex.value
        return true
      }
    }
    if (event.isComposing || event.keyCode === 229)
      return false
    if (event.key === 'Escape' && activeTrigger.value) {
      event.preventDefault()
      if (selectedSuggestionKeys.value.size) {
        clearMultiSelect()
        return true
      }
      activeTrigger.value = null
      return true
    }
    if (!suggestions.value.length) {
      if (activeTrigger.value?.kind === 'mention' && shouldSubmitChatComposerKey(event)) {
        event.preventDefault()
        return true
      }
      return false
    }
    if (shouldRangeSelectMention(event) && activeTrigger.value?.kind === 'mention') {
      event.preventDefault()
      const delta = event.key === 'ArrowDown' ? 1 : -1
      const previous = activeSuggestionIndex.value < 0
        ? (delta === 1 ? 0 : suggestions.value.length - 1)
        : activeSuggestionIndex.value
      if (multiSelectAnchor.value === null)
        multiSelectAnchor.value = previous
      const next = (previous + delta + suggestions.value.length) % suggestions.value.length
      activeSuggestionIndex.value = next
      selectedSuggestionKeys.value = rangeSuggestionKeys(suggestions.value, multiSelectAnchor.value, next)
      return true
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      multiSelectAnchor.value = null
      const delta = event.key === 'ArrowDown' ? 1 : -1
      activeSuggestionIndex.value = activeSuggestionIndex.value < 0
        ? (delta === 1 ? 0 : suggestions.value.length - 1)
        : (activeSuggestionIndex.value + delta + suggestions.value.length) % suggestions.value.length
      return true
    }
    if ((event.key === 'Tab' && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) || shouldSubmitChatComposerKey(event)) {
      event.preventDefault()
      if (activeSuggestionIndex.value < 0)
        return true
      const selected = selectedMentionFileOptions(suggestions.value, selectedSuggestionKeys.value)
      if (event.key !== 'Tab' && selected.length) {
        clearMultiSelect()
        if (selected.length > 1 && onSelectMany)
          onSelectMany(selected)
        else
          onSelect(selected[0], 'select')
        return true
      }
      clearMultiSelect()
      onSelect(suggestions.value[activeSuggestionIndex.value]?.option, event.key === 'Tab' ? 'complete' : 'select')
      return true
    }
    {
      const option = activeSuggestionIndex.value >= 0
        ? suggestions.value[activeSuggestionIndex.value]?.option
        : undefined
      if (shouldSelectFileWithSpace(COMPOSER_AT_KEYBOARD_ENHANCED, event, option, activeSuggestionIndex.value)) {
        event.preventDefault()
        clearMultiSelect()
        onSelect(option, 'select')
        return true
      }
    }
    return false
  }

  return {
    activeSuggestionIndex,
    activeTrigger,
    closeSuggestions: () => {
      clearMultiSelect()
      activeTrigger.value = null
    },
    contextOptions,
    sessionScope,
    contextLoadFailed,
    handleKeydown,
    isLoadingContext,
    loadContextOptions,
    selectedSuggestionKeys,
    sourceOptions,
    suggestions,
  }
}
