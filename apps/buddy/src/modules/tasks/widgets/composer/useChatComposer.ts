import type { BuddyChatCommandName } from '@buddy-shared/conversation/buddyChatCommands'
import type { BuddyInputMaterial } from '@buddy-shared/conversation/buddyInputMaterial'
import type { BuddyActorReference, BuddyMessageQuote } from '@buddy-shared/conversation/buddyUserContent'
import type { Editor, JSONContent } from '@tiptap/core'
import type { UseChatComposerOptions } from './typing'
import type { ChatComposerSubmitPayload, ChatComposerTrigger, ChatPromptContextOption } from '@/modules/prompt-input'
import { BUDDY_ATTACHMENT_COUNT_LIMIT, BUDDY_ATTACHMENT_TOTAL_BYTES_LIMIT } from '@buddy-shared/conversation/attachmentPolicy'
import { getBuddyChatCommandDefinition, isBuddyRunChatCommand, parseBuddyChatCommand } from '@buddy-shared/conversation/buddyChatCommands'
import { composerReferencePath } from '@buddy-shared/conversation/composerReferencePath'
import { computed, onScopeDispose, shallowRef, watch } from 'vue'
import { CHAT_PROMPT_DIRECTIVE_NODE_NAME, getChatComposerResourceIds, serializeChatComposerContent } from '@/modules/prompt-input'
import { addChatComposerQuote, insertChatComposerActorReference, insertChatComposerQuoteReference, insertChatComposerResources, insertChatComposerSessionReferences, insertResolvedChatComposerResources, removeChatComposerPanelResource, removeChatComposerQuote, removeChatComposerResource, removeChatComposerSessionReference } from '@/modules/prompt-input/ui'
import { useConversationMcpPanel } from '@/modules/tasks/state/runs/conversationMcpPanel'
import { useConversationStatusPanel } from '@/modules/tasks/state/runs/conversationStatusPanel'
import { resolveComposerResourcePreviewUrl } from '../../model/attachments/chatAttachmentView'
import { resolveChatComposerModelInputIssue } from '../../model/composer/chatComposerModelCapability'
import { localReferenceOf, workspaceReferenceOf } from '../../model/composer/composerFileInput'
import { isPastedTextResource } from '../../model/composer/pastedText'
import { getInputMaterialViews } from '../../model/materials/inputMaterialView'
import { composerParentDirectory } from './chatComposerSourcePresentation'
import { useChatComposerEditor } from './useChatComposerEditor'
import { useChatComposerSuggestions } from './useChatComposerSuggestions'
import { useComposerCommands } from './useComposerCommands'
import { useComposerPastedText } from './useComposerPastedText'
import { composerDirectoryInput, composerResourcePath, useComposerResourceReedit } from './useComposerResourceReedit'

export function useChatComposer(options: UseChatComposerOptions) {
  const localCommands = useComposerCommands(options.editorKey, chooseCommand)
  const conversationStatusPanel = useConversationStatusPanel()
  const conversationMcpPanel = useConversationMcpPanel()
  const pendingSelection = shallowRef<symbol>()
  const resourceById = computed(() => new Map(options.resources.value.map(entry => [entry.resource.resourceId, entry])))
  const query = useChatComposerSuggestions(options, selectSuggestion, getImageLabel, selectSuggestions, getEditor)
  const reedit = useComposerResourceReedit(options, query)
  const { editor, contentJSON, imageLabels, isComposing, serializedContent, pasteIssueMessage, showAttachmentIssue, historyPastePending } = useChatComposerEditor({
    isLinuxWorkspace: options.isLinuxWorkspace,
    restoreHistoryInput: options.restoreHistoryInput,
    pasteTextAsAttachment: options.pasteTextAsAttachment,
    chineseInputTriggers: options.chineseInputTriggers,
    composerReferenceReedit: options.composerReferenceReedit,
    composerContent: options.composerContent,
    draft: options.draft,
    draftId: options.draftId,
    editorKey: options.editorKey,
    isSending: options.isSending,
    language: options.language,
    rejectedResourceIds: options.rejectedResourceIds,
    resources: options.resources,
    onUpdateContent: options.onUpdateContent,
    onTrigger: (trigger) => { query.activeTrigger.value = trigger },
    onSuggestionKeydown: (event) => {
      if (event.key === 'Escape' && pendingSelection.value) {
        pendingSelection.value = undefined
        event.preventDefault()
        return true
      }
      if (event.key === 'ArrowLeft' && event.altKey && !event.shiftKey && !event.ctrlKey && !event.metaKey && query.activeTrigger.value?.kind === 'mention') {
        if (query.sessionScope.value) {
          event.preventDefault()
          leaveSessions()
          return true
        }
        if (query.mentionTab.value !== 'all' && query.mentionTab.value !== 'files')
          return false
        const directory = query.contextOptions.value.directory
        const parent = directory && composerParentDirectory(directory)
        if (parent) {
          event.preventDefault()
          navigateDirectory(parent)
          return true
        }
      }
      return query.handleKeydown(event)
    },
    onPasteFiles: files => attachFiles(files, 'both', 'clipboard'),
    onPasteText: pasteText,
    onPasteSessionReferences: (references, text) => {
      const current = editor.value
      if (!current?.isEditable || options.isSending.value)
        return
      insertChatComposerSessionReferences(current, references)
      if (text)
        current.chain().focus().insertContent({ type: 'text', text }).run()
    },
    onSubmit: submit,
    onLocateResource: locateResource,
    onLocateQuote: reference => options.onLocateMaterial?.({ kind: reference.quoteKind === 'message' ? 'message_quote' : 'resource_quote', id: reference.quoteId }),
  }, reedit)

  function getEditor(): Editor | undefined {
    return editor.value
  }

  let editingSession = 0
  function invalidateSelection() {
    editingSession += 1
    pendingSelection.value = undefined
  }
  watch([options.draftId, options.editorKey, options.isSending, editor, query.isReediting], invalidateSelection, { flush: 'sync' })
  onScopeDispose(invalidateSelection)

  const resourceIds = computed(() => getChatComposerResourceIds(contentJSON.value))
  const pastedText = useComposerPastedText(options, editor, resourceIds)

  function pasteText(text: string) {
    pastedText.paste(text)
  }

  function locateResource(id: string) {
    if (!pastedText.open(id))
      options.onLocateResource?.(id)
  }
  const quotes = computed(() => serializedContent.value.userContent?.quotes ?? [])
  const resourceQuotes = computed(() => serializedContent.value.userContent?.resourceQuotes ?? [])
  const sessionReferences = computed(() => serializedContent.value.userContent?.sessionReferences ?? [])
  const modelInputIssue = computed(() => resolveChatComposerModelInputIssue({
    isLinuxWorkspace: options.isLinuxWorkspace?.value,
    hasSessionReferences: sessionReferences.value.length > 0,
    model: options.selectedModel.value,
    modelSelection: {
      reasoning: options.selectedEffort.value,
      serviceTier: options.selectedServiceTier.value,
    },
    resourceIds: resourceIds.value,
    resources: options.resources.value,
  }))
  const isLocalCommand = computed(() => localCommands.handles(serializedContent.value))
  const canSubmit = computed(() => !historyPastePending.value && !query.isReediting.value && !pendingSelection.value && (isLocalCommand.value
    ? !localCommands.pending.value && !options.isSending.value
    : options.canSend.value && modelInputIssue.value === null && (
      (serializedContent.value.userContent?.sessionReferences?.length
        ? serializedContent.value.content.trim().length > 0
        : serializedContent.value.content.length > 0 || resourceIds.value.length > 0 || quotes.value.length > 0 || resourceQuotes.value.length > 0)
    ) && resourceIds.value.every(id => resourceById.value.get(id)?.resource.state === 'ready')))
  const panelResources = computed(() => (contentJSON.value.attrs?.panelResourceIds as string[] ?? [])
    .flatMap(id => resourceById.value.get(id) ?? []))
  const materials = computed(() => serializedContent.value.userContent
    ? getInputMaterialViews(serializedContent.value.userContent, (id) => {
        const entry = resourceById.value.get(id)
        return entry
          ? {
              resource: { ...entry.resource, path: composerResourcePath(entry.resource, options.isLinuxWorkspace?.value) },
              canRetry: entry.canRetry,
              imageLabel: imageLabels.value.get(id),
              previewUrl: resolveComposerResourcePreviewUrl(entry.resource),
              textPreview: entry.resource.state === 'ready' && isPastedTextResource(entry.resource),
              textLineCount: pastedText.lineCount(id),
            }
          : undefined
      })
    : [])

  function getDraftEditor() {
    reedit.cancel()
    return editor.value
  }

  function removeMaterial(material: BuddyInputMaterial) {
    const current = getDraftEditor()
    if (!current)
      return
    if (material.kind === 'resource')
      removeChatComposerResource(current, material.id)
    else if (material.kind === 'session')
      removeChatComposerSessionReference(current, material.id)
    else
      removeChatComposerQuote(current, material.kind === 'message_quote' ? 'message' : 'resource', material.id)
  }

  function getImageLabel(resourceId: string): string | undefined {
    return imageLabels.value.get(resourceId)
  }

  function chooseCommand(name: string) {
    const current = editor.value
    if (!current || !current.isEditable || options.isSending.value)
      return
    const range = findTypedCommandRange(name)
    if (!range)
      return
    current.chain().focus().setTextSelection(range.to).run()
    query.activeTrigger.value = { kind: 'slash', query: name, exactCommand: true }
  }

  function submit() {
    const current = editor.value
    if (!current?.isEditable || options.isSending.value || historyPastePending.value || query.isReediting.value || pendingSelection.value)
      return
    const payload = serializeChatComposerContent(current.getJSON())
    if (localCommands.handles(payload)) {
      void localCommands.execute(current, payload)
      return
    }
    const command = parseBuddyChatCommand(payload.content)
    if (command) {
      const definition = getBuddyChatCommandDefinition(command.name)
      if (definition.kind === 'action' && definition.action !== 'run') {
        replaceTypedCommand(command.name)
        return
      }
      if (definition.kind === 'prompt')
        replaceTypedCommand(command.name)
    }
    const submitted = current.getJSON()
    const serialized = serializeChatComposerContent(submitted)
    if (!canSubmitDocument(serialized, getChatComposerResourceIds(submitted)))
      return
    options.onSend(serialized)
  }

  function canSubmitDocument(
    serialized: ChatComposerSubmitPayload,
    submittedResourceIds: readonly string[],
  ): boolean {
    return options.canSend.value
      && modelInputIssue.value === null
      && Boolean(serialized.userContent?.sessionReferences?.length
        ? serialized.content.trim().length
        : serialized.content.length || submittedResourceIds.length || serialized.userContent?.quotes?.length || serialized.userContent?.resourceQuotes?.length)
      && submittedResourceIds.every(id => resourceById.value.get(id)?.resource.state === 'ready')
  }

  function applyCommand(name: BuddyChatCommandName, range: { from: number, to: number }, trailingSpace = false) {
    query.closeSuggestions()
    const definition = getBuddyChatCommandDefinition(name)
    if (definition.kind === 'action' && definition.action === 'workbench') {
      const current = editor.value
      return current ? localCommands.executeAction(current, definition.commandId, range) : false
    }
    if (definition.kind === 'action' && definition.action === 'view') {
      const panel = name === 'mcp' ? conversationMcpPanel : conversationStatusPanel
      if (!panel)
        return false
      const applied = editor.value?.chain().focus().deleteRange(range).run() ?? false
      if (!applied)
        return false
      panel.open()
      return true
    }
    const content: JSONContent[] = definition.kind === 'action' && definition.action === 'input'
      ? [{ type: 'text', text: '$' }]
      : [{
          type: CHAT_PROMPT_DIRECTIVE_NODE_NAME,
          attrs: { directive: 'slash_command', commandMode: definition.kind, value: `/${name}` },
        }, ...trailingSpace ? [{ type: 'text', text: ' ' }] : []]
    return editor.value?.chain().focus().insertContentAt(range, content).run() ?? false
  }

  function replaceTypedCommand(name: BuddyChatCommandName): boolean {
    const range = findTypedCommandRange(name)
    return range ? applyCommand(name, range) : false
  }

  function findTypedCommandRange(name: string): { from: number, to: number } | null {
    let range: { from: number, to: number } | null = null
    let foundContent = false
    editor.value?.state.doc.descendants((node, position) => {
      if (foundContent || !node.isInline)
        return !foundContent
      if (node.type.name === 'hardBreak' || (node.isText && !node.text?.trim()))
        return
      foundContent = true
      const match = node.isText ? new RegExp(`^(\\s*)/${name}(?=\\s|$)`, 'i').exec(node.text!) : null
      if (match) {
        const from = position + match[1]!.length
        range = { from, to: from + name.length + 1 }
      }
      return false
    })
    return range
  }

  async function resolveOption(option: ChatPromptContextOption, draftId: string, pending: readonly string[]): Promise<string | null> {
    if (option.resourceId) {
      const resource = resourceById.value.get(option.resourceId)?.resource
      return resource?.draftId === draftId && resource.state === 'ready' && resourceIds.value.includes(resource.resourceId) ? resource.resourceId : null
    }
    return option.source ? options.selectSource(option.source, draftId, pending) : null
  }

  function canInsertResources(ids: readonly string[]) {
    const rejected = options.rejectedResourceIds()
    if (ids.some((id) => {
      const resource = resourceById.value.get(id)?.resource
      return rejected.has(id) || (resource && (resource.draftId !== options.draftId.value || resource.state === 'failed'))
    })) {
      showAttachmentIssue('desktop.chat.attachmentImportFailed')
      return false
    }
    const retained = reedit.current ? getChatComposerResourceIds(reedit.current.editor.getJSON()) : resourceIds.value
    const all = new Set([...retained, ...ids])
    let bytes = 0
    for (const id of all) {
      const entry = resourceById.value.get(id)
      if (entry && !workspaceReferenceOf(entry.resource) && !localReferenceOf(entry.resource) && (entry.accepted || !entry.resource.sourcePath))
        bytes += entry.resource.sizeBytes
    }
    if (all.size <= BUDDY_ATTACHMENT_COUNT_LIMIT && bytes <= BUDDY_ATTACHMENT_TOTAL_BYTES_LIMIT)
      return true
    showAttachmentIssue('desktop.chat.attachmentLimit')
    return false
  }

  function attachFiles(files: readonly File[], placement: 'panel' | 'both', origin: 'file' | 'clipboard' = 'file') {
    const current = getDraftEditor()
    if (!current?.isEditable || options.isSending.value || historyPastePending.value)
      return
    insertChatComposerResources(current, options.beginImport(files, origin), placement)
  }

  function removeResource(resourceId: string) {
    const current = getDraftEditor()
    if (!current)
      return false
    return removeChatComposerResource(current, resourceId)
  }

  function mentionActor(reference: BuddyActorReference) {
    const current = getDraftEditor()
    if (!current || !current.isEditable || options.isSending.value)
      return false
    const position = current.state.selection.to
    if (!insertChatComposerActorReference(current, reference, { from: position, to: position }))
      return false
    query.closeSuggestions()
    current.commands.focus()
    return true
  }

  async function selectSuggestions(fileOptions: ChatPromptContextOption[]) {
    const current = editor.value
    const trigger = query.activeTrigger.value
    if (!current?.isEditable || options.isSending.value || trigger?.kind !== 'mention' || !fileOptions.length || fileOptions.some(option => option.kind !== 'file'))
      return
    const range = composerInsertRange(current, trigger)
    const draftId = options.draftId.value
    const edit = reedit.current
    if (!edit && resourceIds.value.length + fileOptions.filter(option => !option.resourceId).length > BUDDY_ATTACHMENT_COUNT_LIMIT) {
      showAttachmentIssue('desktop.chat.attachmentLimit')
      return
    }
    const { doc, selection } = current.state
    const request = Symbol('composer-selection')
    pendingSelection.value = request
    query.closeSuggestions()
    const isCurrent = () => pendingSelection.value === request && current === editor.value && !current.isDestroyed && current.isEditable
      && !options.isSending.value && draftId === options.draftId.value && (!edit || (edit === reedit.current && doc === current.state.doc))
    const resolve = async () => {
      const ids: Array<string | null> = []
      const sources = []
      for (const option of fileOptions) {
        const existing = reedit.originalId(option)
        if (!existing && !option.resourceId && option.source) {
          sources.push(option.source)
          ids.push(null)
          continue
        }
        const id = existing ?? await resolveOption(option, draftId, [])
        if (!id || !isCurrent())
          return []
        ids.push(id)
      }
      if (!sources.length)
        return ids.filter(id => id !== null)
      const pending = ids.filter(id => id !== null)
      const selected = sources.length === 1
        ? [await options.selectSource(sources[0]!, draftId, pending)]
        : await options.selectSources(sources, draftId, pending)
      if (!isCurrent() || selected.length !== sources.length || selected.some(id => !id))
        return []
      let next = 0
      return ids.map(id => id ?? selected[next++]!)
    }

    try {
      if (edit) {
        const ids = await resolve()
        if (isCurrent())
          reedit.confirm(ids.length && canInsertResources(ids) ? ids : [])
        return
      }
      const inserted = await insertResolvedChatComposerResources(current, range, resolve, true, ids => isCurrent() && canInsertResources(ids))
      if (!inserted && isCurrent() && doc === current.state.doc && selection.eq(current.state.selection) && current.isFocused)
        query.activeTrigger.value = trigger
    }
    catch {
      if (isCurrent()) {
        reedit.cancel()
        showAttachmentIssue('desktop.chat.attachmentImportFailed')
      }
    }
    finally {
      if (pendingSelection.value === request)
        pendingSelection.value = undefined
    }
  }

  function selectSuggestion(option: ChatPromptContextOption | undefined, action: 'complete' | 'select' = 'select') {
    const currentEditor = editor.value
    const trigger = query.activeTrigger.value
    if (!currentEditor || !currentEditor.isEditable || options.isSending.value || !trigger || !option || (reedit.current && option.kind !== 'file'))
      return

    const range = composerInsertRange(currentEditor, trigger)
    if (option.kind === 'actorReference' && option.actorReference) {
      insertChatComposerActorReference(currentEditor, option.actorReference, range)
      query.closeSuggestions()
      currentEditor.commands.focus()
      return
    }
    if (option.kind === 'quoteReference' && option.quoteReference) {
      insertChatComposerQuoteReference(currentEditor, option.quoteReference, range)
      query.closeSuggestions()
      currentEditor.commands.focus()
      return
    }
    if (option.kind === 'sessionGroup' && option.sessionScope) {
      query.sessionScope.value = option.sessionScope
      currentEditor.chain().focus().insertContentAt(range, { type: 'text', text: '@' }).run()
      void query.loadContextOptions('')
      return
    }
    if (option.kind === 'sessionReference' && option.sessionReference) {
      insertChatComposerSessionReferences(currentEditor, [option.sessionReference], range)
      query.closeSuggestions()
      currentEditor.commands.focus()
      return
    }
    if (action === 'complete' && option.entryKind === 'directory' && option.path) {
      navigateDirectory(option.path)
      return
    }
    if (action === 'complete' && option.kind === 'file' && option.path) {
      const path = composerReferencePath(option.path, query.contextOptions.value.directory?.workingDirectory)
      const text = /[\s"\\]/u.test(path) ? `@${JSON.stringify(path)}` : `@${path}`
      currentEditor.chain().focus().insertContentAt(range, { type: 'text', text }).run()
      return
    }
    if (option.kind === 'file') {
      void selectSuggestions([option])
      return
    }
    query.activeTrigger.value = null
    if (option.kind === 'slashCommand' && option.commandId) {
      query.closeSuggestions()
      currentEditor.chain().focus().insertContentAt(range, [{ type: CHAT_PROMPT_DIRECTIVE_NODE_NAME, attrs: { directive: 'slash_command', commandMode: 'action', commandId: option.commandId, value: option.value } }, { type: 'text', text: ' ' }]).run()
      return
    }
    const command = option.kind === 'slashCommand' ? parseBuddyChatCommand(option.value) : null
    if (option.kind === 'slashCommand') {
      if (!command)
        return
      if (applyCommand(command.name, range, true) && isBuddyRunChatCommand(command.name))
        submit()
      return
    }
    currentEditor
      .chain()
      .focus()
      .deleteRange(range)
      .insertContent({
        type: CHAT_PROMPT_DIRECTIVE_NODE_NAME,
        attrs: { directive: 'skill', value: option.value, skill: option.skill ?? null },
      })
      .insertContent(' ')
      .run()
  }

  function leaveSessions() {
    const current = editor.value
    const trigger = query.activeTrigger.value
    if (!current || trigger?.kind !== 'mention')
      return
    query.sessionScope.value = undefined
    const range = composerInsertRange(current, trigger)
    current.chain().focus().insertContentAt(range, { type: 'text', text: '@' }).run()
    void query.loadContextOptions('')
  }

  function navigateDirectory(path: string) {
    const currentEditor = editor.value
    const trigger = query.activeTrigger.value
    if (!currentEditor || !trigger || trigger.kind !== 'mention')
      return
    const text = composerDirectoryInput(path, query.contextOptions.value.directory?.workingDirectory)
    const range = composerInsertRange(currentEditor, trigger)
    currentEditor.chain().focus().insertContentAt(range, { type: 'text', text }).run()
  }

  async function selectPanelSource(option: ChatPromptContextOption): Promise<boolean> {
    const currentEditor = editor.value
    if (!currentEditor || !currentEditor.isEditable || options.isSending.value || option.kind !== 'file')
      return false
    reedit.cancel()
    const session = editingSession
    const resourceId = await resolveOption(option, options.draftId.value, [])
    if (!resourceId || session !== editingSession || currentEditor !== editor.value || options.isSending.value)
      return false
    return insertChatComposerResources(currentEditor, [resourceId], 'panel')
  }

  function composerInsertRange(currentEditor: Editor, trigger: ChatComposerTrigger) {
    const to = currentEditor.state.selection.from
    return reedit.range() ?? { from: Math.max(1, to - (trigger.rawQuery ?? trigger.query).length - 1), to }
  }

  return {
    pasteIssueMessage,
    materials,
    removeMaterial,
    activeSuggestionIndex: query.activeSuggestionIndex,
    activeTrigger: query.activeTrigger,
    isComposing,
    attachFiles,
    canSubmit,
    isLocalCommand,
    closeSuggestions() {
      reedit.cancel()
      query.closeSuggestions()
    },
    mentionTab: query.mentionTab,
    setMentionTab: query.setMentionTab,
    mentionFilter: query.mentionFilter,
    setMentionFilter: query.setMentionFilter,
    isReediting: query.isReediting,
    toggleMentionSelection: query.toggleMentionSelection,
    confirmMentionSelection: query.confirmMentionSelection,
    contextOptions: query.contextOptions,
    editor,
    isLoadingContext: query.isLoadingContext,
    contextLoadFailed: query.contextLoadFailed,
    loadContextOptions: query.loadContextOptions,
    navigateDirectory,
    leaveSessions,
    sessionScope: query.sessionScope,
    modelInputIssue,
    mentionActor,
    panelResources,
    quotes,
    resourceQuotes,
    removeResourceQuote(id: string) {
      removeChatComposerQuote(getDraftEditor(), 'resource', id)
    },
    sessionReferences,
    addQuote: (quote: BuddyMessageQuote) => addChatComposerQuote(options.isSending.value ? undefined : getDraftEditor(), quote),
    removeQuote: (id: string) => removeChatComposerQuote(getDraftEditor(), 'message', id),
    removeSessionReference(id: string) {
      const current = getDraftEditor()
      if (!current)
        return false
      return removeChatComposerSessionReference(current, id)
    },
    removeResource,
    removePanelResource(id: string) {
      const current = getDraftEditor()
      return current && removeChatComposerPanelResource(current, id)
    },
    pastedText,
    selectPanelSource,
    selectSuggestion,
    selectedSuggestionKeys: query.selectedSuggestionKeys,
    submit,
    sourceOptions: query.sourceOptions,
    suggestions: query.suggestions,
  }
}
