import type { BuddyChatCommandName } from '@buddy-shared/conversation/buddyChatCommands'
import type { BuddyInputMaterial } from '@buddy-shared/conversation/buddyInputMaterial'
import type { BuddyActorReference, BuddyMessageQuote } from '@buddy-shared/conversation/buddyUserContent'
import type { Editor, JSONContent } from '@tiptap/core'
import type { UseChatComposerOptions } from './typing'
import type { ChatComposerSessionScope, ChatComposerSubmitPayload, ChatComposerTrigger, ChatPromptContextOption } from '@/modules/prompt-input'
import { isBrowserTabQuote, readBrowserTabTarget } from '@buddy-shared/browser/browserTabReference'
import { BUDDY_ATTACHMENT_COUNT_LIMIT, BUDDY_ATTACHMENT_TOTAL_BYTES_LIMIT } from '@buddy-shared/conversation/attachmentPolicy'
import { getBuddyChatCommandDefinition, isBuddyRunChatCommand, parseBuddyChatCommand } from '@buddy-shared/conversation/buddyChatCommands'
import { BUDDY_SESSION_REFERENCE_LIMIT } from '@buddy-shared/conversation/buddyUserContent'
import { composerReferencePath } from '@buddy-shared/conversation/composerReferencePath'
import { composerMentionShortcuts } from '@buddy-shared/shortcuts/composerMentionShortcut'
import { matchesKeybinding } from '@buddy-shared/shortcuts/keybinding'
import { computed, inject, onScopeDispose, shallowRef, watch } from 'vue'
import { CHAT_PROMPT_DIRECTIVE_NODE_NAME, getChatComposerResourceIds, serializeChatComposerContent, shouldSubmitChatComposerKey } from '@/modules/prompt-input'
import { addChatComposerQuote, insertChatComposerActorReference, insertChatComposerQuoteReference, insertChatComposerResources, insertChatComposerSessionReferences, removeChatComposerPanelResource, removeChatComposerQuote, removeChatComposerResource, removeChatComposerSessionReference, replaceChatComposerRangeWithMentions, resolveChatComposerRange } from '@/modules/prompt-input/ui'
import { useConversationMcpPanel } from '@/modules/tasks/state/runs/conversationMcpPanel'
import { useConversationStatusPanel } from '@/modules/tasks/state/runs/conversationStatusPanel'
import { rendererDiagnosticKey } from '@/platform/runtime/RendererDiagnostics'
import { resolveComposerResourcePreviewUrl } from '../../model/attachments/chatAttachmentView'
import { resolveChatComposerModelInputIssue } from '../../model/composer/chatComposerModelCapability'
import { localReferenceOf, workspaceReferenceOf } from '../../model/composer/composerFileInput'
import { isFileTab } from '../../model/composer/mentionTypeFilter'
import { isPastedTextResource } from '../../model/composer/pastedText'
import { getInputMaterialViews } from '../../model/materials/inputMaterialView'
import { composerParentDirectory } from './chatComposerSourcePresentation'
import { useChatComposerEditor } from './useChatComposerEditor'
import { useChatComposerSuggestions } from './useChatComposerSuggestions'
import { useComposerCommands } from './useComposerCommands'
import { useComposerPastedText } from './useComposerPastedText'
import { composerDirectoryInput, composerDirectoryQuery, composerResourcePath, useComposerResourceReedit } from './useComposerResourceReedit'

export function useChatComposer(options: UseChatComposerOptions) {
  const localCommands = useComposerCommands(options.editorKey, chooseCommand)
  const conversationStatusPanel = useConversationStatusPanel()
  const conversationMcpPanel = useConversationMcpPanel()
  const report = inject(rendererDiagnosticKey, null)
  const pendingSelection = shallowRef<symbol>()
  const selectionSlow = shallowRef(false)
  const sessionLimitReached = shallowRef(false)
  const resourceById = computed(() => new Map(options.resources.value.map(entry => [entry.resource.resourceId, entry])))
  const mentionShortcuts = computed(() => options.mentionShortcuts?.value ?? composerMentionShortcuts())
  const query = useChatComposerSuggestions(options, selectSuggestion, getImageLabel, selectSuggestions, getEditor)
  watch(pendingSelection, (request, _, onCleanup) => {
    selectionSlow.value = false
    if (!request)
      return
    const timer = setTimeout(() => {
      selectionSlow.value = true
    }, 180)
    onCleanup(() => clearTimeout(timer))
  }, { flush: 'sync' })
  watch([query.activeTrigger, query.selectedMentions, query.sessionScope, query.mentionTab], () => {
    sessionLimitReached.value = false
  }, { flush: 'sync' })
  const visitedDirectories = new Set<string>()
  watch(() => query.activeTrigger.value?.kind, () => visitedDirectories.clear(), { flush: 'sync' })
  const reedit = useComposerResourceReedit(options, query)
  const { editor, contentJSON, imageLabels, isComposing, serializedContent, pasteIssueMessage, showAttachmentIssue, addResourceQuote, historyPastePending } = useChatComposerEditor({
    browserPickerPending: query.browser.pending,
    isLinuxWorkspace: options.isLinuxWorkspace,
    restoreHistoryInput: options.restoreHistoryInput,
    pasteTextAsAttachment: options.pasteTextAsAttachment,
    chineseInputTriggers: options.chineseInputTriggers,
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
    onSuggestionKeydown: handleSuggestionKeydown,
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

  function cancelSelection() {
    pendingSelection.value = undefined
    reedit.cancel(true)
  }

  function handleSuggestionKeydown(event: KeyboardEvent) {
    if (event.key === 'Escape' && pendingSelection.value) {
      cancelSelection()
      event.preventDefault()
      return true
    }
    const shortcuts = mentionShortcuts.value
    if (query.activeTrigger.value?.kind === 'mention' && matchesKeybinding(event, shortcuts.back, shortcuts.platform)) {
      if (query.sessionScope.value) {
        event.preventDefault()
        changeSessionScope()
        return true
      }
      if (isFileTab(query.mentionTab.value) && navigateDirectory()) {
        event.preventDefault()
        return true
      }
    }
    return query.handleKeydown(event, shortcuts)
  }

  function handleEditKeydown(event: KeyboardEvent) {
    const edit = reedit.current
    if (!edit || event.isComposing || event.keyCode === 229)
      return
    const unchanged = query.activeTrigger.value?.query === edit.initial && !query.navigated
    if ((event.key === 'Escape' && (pendingSelection.value || !query.selectedMentions.value.size))
      || (shouldSubmitChatComposerKey(event) && unchanged && !query.selectedMentions.value.size)) {
      event.preventDefault()
      reedit.cancel(true)
      return
    }
    if (!pendingSelection.value)
      handleSuggestionKeydown(event)
  }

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
    hasBrowserReferences: resourceQuotes.value.some(isBrowserTabQuote),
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

  function removeResourceQuote(id: string) {
    const current = getDraftEditor()
    if (!current?.isEditable || options.isSending.value)
      return
    const quote = resourceQuotes.value.find(quote => quote.id === id)
    const target = quote && readBrowserTabTarget(quote)
    removeChatComposerQuote(current, 'resource', id)
    if (target)
      query.browser.discard(target.referenceId)
  }

  function removeMaterial(material: BuddyInputMaterial) {
    if (material.kind === 'resource_quote')
      return removeResourceQuote(material.id)
    const current = getDraftEditor()
    if (!current)
      return
    if (material.kind === 'resource')
      removeChatComposerResource(current, material.id)
    else if (material.kind === 'session')
      removeChatComposerSessionReference(current, material.id)
    else
      removeChatComposerQuote(current, 'message', material.id)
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
    const tabs = serialized.userContent?.resourceQuotes?.filter(isBrowserTabQuote) ?? []
    if (tabs.length) {
      const ids = tabs.flatMap(quote => readBrowserTabTarget(quote)?.referenceId ?? [])
      if (ids.length !== tabs.length || !options.browserMentions?.value) {
        showAttachmentIssue('desktop.chat.browserExpired')
        return
      }
      void sendWithTabs(current, serialized, ids)
      return
    }
    options.onSend(serialized)
  }

  async function sendWithTabs(current: Editor, payload: ChatComposerSubmitPayload, ids: string[]) {
    const context = options.browserMentions?.value
    if (!context)
      return
    const request = Symbol('browser tab validation')
    const doc = current.state.doc
    pendingSelection.value = request
    let valid = false
    try {
      valid = await context.api.areReferencesCurrent(context.conversationId, ids)
    }
    catch {
      // The host may have restarted. A saved quote cannot restore a live tab.
    }
    if (pendingSelection.value !== request)
      return
    pendingSelection.value = undefined
    if (current.state.doc !== doc || options.browserMentions?.value !== context)
      return
    if (!valid) {
      showAttachmentIssue('desktop.chat.browserExpired')
      return
    }
    if (canSubmitDocument(payload, resourceIds.value))
      options.onSend(payload)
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
    const retained = reedit.retainedIds() ?? resourceIds.value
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

  function measureSelection(current: Editor, startedAt: number, count: number, active: boolean) {
    if (!report)
      return
    const resolvedAt = performance.now()
    if (resolvedAt - startedAt >= 500)
      report({ event: 'workbench.composer.resolve_slow', level: 'warn', durationMs: Math.round(resolvedAt - startedAt), count })
    if (!active)
      return
    const document = current.view.dom.ownerDocument
    if (document.hidden)
      return
    document.defaultView?.requestAnimationFrame(() => {
      const durationMs = Math.round(performance.now() - resolvedAt)
      if (durationMs >= 500 && !document.hidden && !current.isDestroyed)
        report({ event: 'workbench.composer.render_slow', level: 'warn', durationMs, count })
    })
  }

  async function selectSuggestions(mentions: ChatPromptContextOption[]) {
    const current = editor.value
    const trigger = query.activeTrigger.value
    if (!current?.isEditable || options.isSending.value || pendingSelection.value || trigger?.kind !== 'mention' || !mentions.length)
      return
    const fileOptions = mentions.filter(option => option.kind === 'file')
    const range = composerInsertRange(current, trigger)
    const draftId = options.draftId.value
    const edit = reedit.current
    if (edit && fileOptions.length !== mentions.length)
      return
    if (mentions.some(option => option.sessionReference)) {
      const ids = new Set(sessionReferences.value.map(reference => reference.id))
      for (const option of mentions) {
        if (option.sessionReference)
          ids.add(option.sessionReference.id)
      }
      if (ids.size > BUDDY_SESSION_REFERENCE_LIMIT) {
        sessionLimitReached.value = true
        return
      }
    }
    if (!edit && resourceIds.value.length + fileOptions.filter(option => !option.resourceId).length > BUDDY_ATTACHMENT_COUNT_LIMIT) {
      showAttachmentIssue('desktop.chat.attachmentLimit')
      return
    }
    const { doc, selection } = current.state
    const startedAt = performance.now()
    const request = Symbol('composer-selection')
    pendingSelection.value = request
    const checked = query.selectedMentions.value
    if (!edit)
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
      const ready = isCurrent() && selected.length === sources.length && selected.every(Boolean)
      measureSelection(current, startedAt, sources.length, ready)
      if (!ready)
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
      await resolveChatComposerRange(current, range, resolve, (target, ids) => {
        if (!isCurrent() || ids.length !== fileOptions.length || (ids.length && !canInsertResources(ids)))
          return false
        const result = replaceChatComposerRangeWithMentions(current, target, mentions, ids)
        if (result !== 'inserted')
          showAttachmentIssue(result === 'session-limit' ? 'desktop.chat.mentionSessionLimit' : 'desktop.chat.mentionUnavailable')
        return result === 'inserted'
      })
    }
    catch {
      if (isCurrent()) {
        reedit.cancel(true)
        showAttachmentIssue('desktop.chat.mentionUnavailable')
      }
    }
    finally {
      if (!edit && isCurrent() && doc === current.state.doc && selection.eq(current.state.selection) && current.isFocused) {
        query.activeTrigger.value = trigger
        query.selectedMentions.value = checked
      }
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
    if (option.kind === 'browser') {
      if (action !== 'select' || pendingSelection.value)
        return
      const quote = query.browser.select(option)
      if (quote) {
        if (addResourceQuote(quote, range) !== 'added')
          query.browser.discard(option.value)
        query.closeSuggestions()
        currentEditor.commands.focus()
      }
      return
    }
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
      changeSessionScope(option.sessionScope)
      return
    }
    if (option.kind === 'sessionReference' && option.sessionReference) {
      if (!insertChatComposerSessionReferences(currentEditor, [option.sessionReference], range)) {
        sessionLimitReached.value = true
        return
      }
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
      if (reedit.current) {
        reedit.update(path)
        return
      }
      const text = /[\s"\\]/u.test(path) ? `@${JSON.stringify(path)}` : `@${path}`
      currentEditor.chain().focus().insertContentAt(range, { type: 'text', text }).scrollIntoView().run()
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

  function changeSessionScope(scope?: ChatComposerSessionScope) {
    const current = editor.value
    const trigger = query.activeTrigger.value
    if (!current || trigger?.kind !== 'mention')
      return
    query.sessionScope.value = scope
    query.resetNavigation()
    void query.loadContextOptions(trigger.query)
  }

  function navigateDirectory(path?: string) {
    const currentEditor = editor.value
    const trigger = query.activeTrigger.value
    const directory = query.contextOptions.value.directory
    const destination = path ?? (directory && composerParentDirectory(directory, visitedDirectories))
    if (!currentEditor || trigger?.kind !== 'mention' || destination == null)
      return false
    if (directory?.status === 'ready')
      visitedDirectories.add(directory.path)
    if (reedit.current) {
      reedit.update(destination ? composerDirectoryQuery(destination, directory?.workingDirectory) : '')
      return true
    }
    const text = destination ? composerDirectoryInput(destination, directory?.workingDirectory) : '@'
    const range = composerInsertRange(currentEditor, trigger)
    return currentEditor.chain().focus().insertContentAt(range, { type: 'text', text }).scrollIntoView().run()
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
    if (reedit.current)
      return { from: reedit.current.from, to: reedit.current.from + 1 }
    return { from: Math.max(1, to - (trigger.rawQuery ?? trigger.query).length - 1), to }
  }

  return {
    pasteIssueMessage,
    materials,
    removeMaterial,
    activeSuggestionIndex: query.activeSuggestionIndex,
    activeTrigger: query.activeTrigger,
    browserNotice: query.browser.notice,
    isComposing,
    attachFiles,
    canSubmit,
    isLocalCommand,
    closeSuggestions() {
      reedit.cancel()
      query.closeSuggestions()
    },
    mentionTab: query.mentionTab,
    mentionShortcutLabels: computed(() => mentionShortcuts.value.labels),
    setMentionTab: query.setMentionTab,
    mentionFilter: query.mentionFilter,
    setMentionFilter: query.setMentionFilter,
    isReediting: query.isReediting,
    editingResourceId: query.editingResourceId,
    sessionLimitReached,
    selectionSlow,
    cancelSelection,
    referenceMenu: reedit.menu,
    referenceEditPending: computed(() => Boolean(query.isReediting.value && pendingSelection.value)),
    updateReferencePath: reedit.update,
    cancelReferenceEdit: reedit.cancel,
    handleEditKeydown,
    toggleMentionSelection: query.toggleMentionSelection,
    confirmMentionSelection: query.confirmMentionSelection,
    clearMentionSelection: query.clearMultiSelect,
    contextOptions: query.contextOptions,
    visitedDirectories,
    editor,
    isLoadingContext: query.isLoadingContext,
    contextLoadFailed: query.contextLoadFailed,
    loadContextOptions: query.loadContextOptions,
    navigateDirectory,
    leaveSessions: () => changeSessionScope(),
    sessionScope: query.sessionScope,
    modelInputIssue,
    mentionActor,
    panelResources,
    quotes,
    resourceQuotes,
    removeResourceQuote,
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
    selectedMentions: query.selectedMentions,
    submit,
    sourceOptions: query.sourceOptions,
    suggestions: query.suggestions,
  }
}
