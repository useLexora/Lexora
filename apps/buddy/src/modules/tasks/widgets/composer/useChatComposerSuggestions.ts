import type { Editor } from '@tiptap/core'
import type { UseChatComposerOptions } from './typing'
import type { ChatComposerContextOptions, ChatComposerSessionScope, ChatComposerTrigger, ChatPromptContextOption } from '@/modules/prompt-input'
import { BUDDY_CHAT_COMMANDS } from '@buddy-shared/conversation/buddyChatCommands'
import { buddyInputMaterialKey, getBuddyInputMaterials } from '@buddy-shared/conversation/buddyInputMaterial'
import { DEFAULT_COMPOSER_MENTION_MULTISELECT_SHORTCUT } from '@buddy-shared/shortcuts/composerMentionShortcut'
import { matchesKeybinding } from '@buddy-shared/shortcuts/keybinding'
import { computed, onScopeDispose, shallowRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { chatComposerDocumentToUserContent, createChatComposerSourceOptions, createChatComposerSuggestions, getChatComposerResourceIds, shouldSubmitChatComposerKey } from '@/modules/prompt-input'
import { useWorkbenchCommands } from '@/shared/ui/contributions/workbenchCommands'
import { workspaceReferenceOf } from '../../model/composer/composerFileInput'
import {
  rangeSuggestionKeys,
  selectedMentionFileOptions,
  suggestionOptionKey,
  toggleSuggestionKey,
} from '../../model/composer/composerMentionMultiSelect'
import { matchesMentionTab } from '../../model/composer/mentionTypeFilter'
import { inputMaterialLabel } from '../../model/materials/inputMaterialView'
import { useComposerMentionPicker } from './useComposerMentionPicker'

function directoryPrefix(query: string) {
  return query.slice(0, Math.max(query.lastIndexOf('/'), query.lastIndexOf('\\')) + 1)
}

export function useChatComposerSuggestions(
  options: Pick<UseChatComposerOptions, 'composerContent' | 'deepSearch' | 'draftId' | 'editorKey' | 'isLinuxWorkspace' | 'language' | 'loadContextOptions' | 'mentionMultiSelectShortcut' | 'mentionPlatform' | 'resources'>,
  onSelect: (option: ChatPromptContextOption | undefined, action?: 'complete' | 'select') => void,
  getImageLabel: (resourceId: string) => string | undefined,
  onSelectMany: (options: ChatPromptContextOption[]) => void,
  getEditor: () => Editor | undefined,
) {
  const commands = useWorkbenchCommands()
  const { t } = useBuddyI18n(options.language)
  const contextOptions = shallowRef<ChatComposerContextOptions>({ files: [], skills: [] })
  const activeTrigger = shallowRef<ChatComposerTrigger | null>(null)
  const activeSuggestionIndex = shallowRef(0)
  const selectedSuggestionKeys = shallowRef(new Set<string>())
  let navigated = false
  let multiSelectAnchor: number | null = null
  const isLoadingContext = shallowRef(false)
  const contextLoadFailed = shallowRef(false)
  let refreshTimer: ReturnType<typeof setTimeout> | undefined
  const sessionScope = shallowRef<ChatComposerSessionScope>()
  const searchSession = crypto.randomUUID()
  let searchController: AbortController | undefined
  let loadedSkillDraftId: string | null = null

  function clearMultiSelect() {
    selectedSuggestionKeys.value = new Set()
    multiSelectAnchor = null
  }

  function resetSelection() {
    clearMultiSelect()
    navigated = false
    activeSuggestionIndex.value = 0
  }

  const picker = useComposerMentionPicker({
    trigger: activeTrigger,
    sessionScope,
    getEditor,
    resetSelection,
    reload: loadContextOptions,
  })
  const fileQuery = shallowRef('')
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
    const kind = picker.mentionFilter.value
    return kind ? files.filter(file => (file.entryKind ?? 'file') === kind) : files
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
    const mention = trigger?.kind === 'mention'
    const results = createChatComposerSuggestions(mention ? { ...trigger, query: picker.query.value.filterQuery } : trigger, {
      ...contextOptions.value,
      files: [...sourceOptions.value, ...(sessionScope.value ? [] : quoteOptions.value)],
      commands: commandOptions.value,
    }, key => t(key))
    return mention ? results.filter(({ option }) => matchesMentionTab(option, picker.mentionTab.value)) : results
  })
  const needsCommandChoice = computed(() => activeTrigger.value?.kind === 'slash' && suggestions.value.filter(({ option }) => option.value === `/${activeTrigger.value?.query}`).length > 1)

  function invalidateQuery() {
    clearTimeout(refreshTimer)
    searchController?.abort()
    isLoadingContext.value = false
  }

  watch(activeTrigger, (trigger, previous) => {
    if (trigger?.kind === 'mention' && previous?.kind === 'mention' && trigger.query === previous.query)
      return
    resetSelection()
    if (needsCommandChoice.value)
      activeSuggestionIndex.value = -1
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
    invalidateQuery()
    searchController = new AbortController()
    const { signal } = searchController
    const mention = activeTrigger.value?.kind === 'mention'
    const searchQuery = mention && query === activeTrigger.value?.query ? picker.query.value.filterQuery : query
    const directory = searchQuery !== null && !sessionScope.value && directoryPrefix(searchQuery) === directoryPrefix(fileQuery.value)
      ? contextOptions.value.directory
      : undefined
    fileQuery.value = searchQuery ?? ''
    isLoadingContext.value = true
    contextLoadFailed.value = false
    contextOptions.value = { files: [], skills: [], directory }
    try {
      const onProgress = (context: ChatComposerContextOptions) => {
        if (!signal.aborted && context !== contextOptions.value)
          applyContext(context, signal)
      }
      const context = await options.loadContextOptions(searchQuery, mention && options.deepSearch.value, sessionScope.value, picker.mentionFilter.value, {
        id: searchSession,
        tab: mention ? picker.mentionTab.value : 'files',
        signal,
        onProgress,
      })
      onProgress(context)
    }
    catch {
      if (!signal.aborted)
        contextLoadFailed.value = true
    }
    finally {
      if (!signal.aborted)
        isLoadingContext.value = false
    }
  }

  function applyContext(context: ChatComposerContextOptions, signal: AbortSignal) {
    const previousRefresh = contextOptions.value.refreshDirectory
    const highlighted = navigated || activeSuggestionIndex.value > 0 ? suggestions.value[activeSuggestionIndex.value]?.option : undefined
    const anchor = multiSelectAnchor === null ? undefined : suggestions.value[multiSelectAnchor]?.option
    contextOptions.value = context
    if (highlighted || anchor || selectedSuggestionKeys.value.size) {
      const indices = new Map(suggestions.value.map(({ option }, index) => [suggestionOptionKey(option), index]))
      if (highlighted)
        activeSuggestionIndex.value = indices.get(suggestionOptionKey(highlighted)) ?? 0
      if (anchor)
        multiSelectAnchor = indices.get(suggestionOptionKey(anchor)) ?? null
      if ([...selectedSuggestionKeys.value].some(key => !indices.has(key)))
        clearMultiSelect()
    }
    const refresh = context.refreshDirectory
    if (refresh === previousRefresh)
      return
    clearTimeout(refreshTimer)
    if (!refresh)
      return
    refreshTimer = setTimeout(async () => {
      try {
        const next = await refresh()
        if (!signal.aborted)
          applyContext(next, signal)
      }
      catch {
        if (!signal.aborted) {
          contextLoadFailed.value = true
          contextOptions.value = { ...contextOptions.value, refreshDirectory: undefined, directory: undefined }
        }
      }
    }, 65)
  }

  watch(options.deepSearch, () => {
    const trigger = activeTrigger.value
    if (trigger?.kind !== 'mention' || !trigger.query || sessionScope.value)
      return
    resetSelection()
    void loadContextOptions(trigger.query)
  }, { flush: 'sync' })

  function toggleMentionSelection(option: ChatPromptContextOption) {
    if (option.kind !== 'file' || activeTrigger.value?.kind !== 'mention')
      return
    const index = suggestions.value.findIndex(item => item.option === option)
    if (index < 0)
      return
    activeSuggestionIndex.value = index
    selectedSuggestionKeys.value = toggleSuggestionKey(selectedSuggestionKeys.value, suggestionOptionKey(option))
    multiSelectAnchor = index
    navigated = true
  }

  function confirmMentionSelection() {
    const selected = selectedMentionFileOptions(suggestions.value, selectedSuggestionKeys.value)
    if (!selected.length || selected.length !== selectedSuggestionKeys.value.size)
      return
    clearMultiSelect()
    if (selected.length === 1)
      onSelect(selected[0], 'select')
    else
      onSelectMany(selected)
  }

  function handleKeydown(event: KeyboardEvent): boolean {
    if (event.isComposing || event.keyCode === 229 || !activeTrigger.value)
      return false
    const handled = handleSuggestionKey(event)
    if (handled)
      event.preventDefault()
    return handled
  }

  function handleSuggestionKey(event: KeyboardEvent): boolean {
    if (event.key === 'Escape') {
      if (selectedSuggestionKeys.value.size)
        clearMultiSelect()
      else
        activeTrigger.value = null
      return true
    }
    if (picker.switchTab(event))
      return true
    const mention = activeTrigger.value?.kind === 'mention'
    const rows = suggestions.value
    if (!rows.length)
      return mention && shouldSubmitChatComposerKey(event)

    const index = activeSuggestionIndex.value
    const option = rows[index]?.option
    if (mention && option?.kind === 'file' && matchesKeybinding(event, options.mentionMultiSelectShortcut?.value ?? DEFAULT_COMPOSER_MENTION_MULTISELECT_SHORTCUT, options.mentionPlatform?.value ?? 'linux')) {
      if (!event.repeat)
        toggleMentionSelection(option)
      return true
    }

    if (event.altKey || event.ctrlKey || event.metaKey)
      return false
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const delta = event.key === 'ArrowDown' ? 1 : -1
      if (event.shiftKey) {
        if (!mention || !rows.some(row => row.option.kind === 'file'))
          return false
        multiSelectAnchor ??= index
        const next = Math.max(0, Math.min(rows.length - 1, index + delta))
        activeSuggestionIndex.value = next
        selectedSuggestionKeys.value = rangeSuggestionKeys(rows, multiSelectAnchor, next)
      }
      else {
        multiSelectAnchor = null
        activeSuggestionIndex.value = index < 0
          ? (delta === 1 ? 0 : rows.length - 1)
          : (index + delta + rows.length) % rows.length
      }
      navigated = true
      return true
    }
    if (shouldSubmitChatComposerKey(event) && selectedSuggestionKeys.value.size) {
      confirmMentionSelection()
      return true
    }
    if ((event.key === 'Tab' && !event.shiftKey) || shouldSubmitChatComposerKey(event)) {
      if (option) {
        clearMultiSelect()
        onSelect(option, event.key === 'Tab' ? 'complete' : 'select')
      }
      return true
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
    toggleMentionSelection,
    confirmMentionSelection,
    mentionTab: picker.mentionTab,
    mentionFilter: picker.mentionFilter,
    setMentionTab: picker.setMentionTab,
    setMentionFilter: picker.setMentionFilter,
    get navigated() { return navigated },
    isReediting: picker.isReediting,
    sourceOptions,
    suggestions,
  }
}
