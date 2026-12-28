import type { BuddyChatCommandName } from '@buddy-shared/conversation/buddyChatCommands'
import type { BuddyInputMaterial } from '@buddy-shared/conversation/buddyInputMaterial'
import type { BuddyActorReference, BuddyMessageQuote } from '@buddy-shared/conversation/buddyUserContent'
import type { BuddyComposerSource } from '@buddy-shared/conversation/composerResource'
import type { Editor, JSONContent } from '@tiptap/core'
import type { Transaction } from '@tiptap/pm/state'
import type { UseChatComposerOptions } from './typing'
import type { ChatComposerSubmitPayload, ChatComposerTrigger, ChatPromptContextOption } from '@/modules/prompt-input'
import { getBuddyChatCommandDefinition, isBuddyRunChatCommand, parseBuddyChatCommand } from '@buddy-shared/conversation/buddyChatCommands'
import { composerReferencePath } from '@buddy-shared/conversation/composerReferencePath'
import { computed, onScopeDispose, shallowRef, watch } from 'vue'
import { CHAT_PROMPT_DIRECTIVE_NODE_NAME, findChatComposerTrigger, getChatComposerResourceIds, serializeChatComposerContent, shouldSubmitChatComposerKey } from '@/modules/prompt-input'
import { addChatComposerQuote, expandChatComposerResourceReference, insertChatComposerActorReference, insertChatComposerQuoteReference, insertChatComposerResources, insertChatComposerSessionReferences, insertResolvedChatComposerResource, insertResolvedChatComposerResources, removeChatComposerPanelResource, removeChatComposerQuote, removeChatComposerResource, removeChatComposerSessionReference, replaceChatComposerRangeWithResourceChip } from '@/modules/prompt-input/ui'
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

interface ChatComposerResourceReedit {
  absolutePath: string
  directory: boolean
  expandedText: string
  from: number
  reference: string
  resourceId: string
  to: number
}

export function useChatComposer(options: UseChatComposerOptions) {
  const localCommands = useComposerCommands(options.editorKey, chooseCommand)
  const conversationStatusPanel = useConversationStatusPanel()
  const conversationMcpPanel = useConversationMcpPanel()
  let editingSession = 0
  watch([options.draftId, options.editorKey], () => {
    editingSession += 1
  }, { flush: 'sync' })
  onScopeDispose(() => {
    editingSession += 1
  })

  const resourceById = computed(() => new Map(options.resources.value.map(entry => [entry.resource.resourceId, entry])))
  const query = useChatComposerSuggestions(options, selectSuggestion, getImageLabel, selectSuggestions)
  const resourceReedit = shallowRef<ChatComposerResourceReedit | null>(null)
  const { editor, contentJSON, imageLabels, serializedContent, pasteIssueMessage, historyPastePending } = useChatComposerEditor({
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
      if (!event.isComposing && event.keyCode !== 229 && event.key === 'ArrowLeft' && event.altKey && !event.shiftKey && !event.ctrlKey && !event.metaKey && query.activeTrigger.value?.kind === 'mention') {
        if (query.sessionScope.value) {
          event.preventDefault()
          leaveSessions()
          return true
        }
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
    onResourceReedit: startResourceReedit,
    onResourceReeditKeydown: handleResourceReeditKeydown,
    onResourceReeditBlur: () => {
      if (resourceReedit.value)
        endResourceReedit('restore')
    },
  })
  watch(editor, (current, previous) => {
    if (previous) {
      previous.off('transaction', trackResourceReeditTransaction)
      previous.off('selectionUpdate', handleResourceReeditSelectionUpdate)
    }
    if (current) {
      current.on('transaction', trackResourceReeditTransaction)
      current.on('selectionUpdate', handleResourceReeditSelectionUpdate)
    }
  }, { immediate: true })
  watch([options.draftId, options.editorKey], () => {
    if (resourceReedit.value)
      endResourceReedit('restore')
  }, { flush: 'sync' })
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
  const canSubmit = computed(() => !historyPastePending.value && !resourceReedit.value && (isLocalCommand.value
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
              resource: { ...entry.resource, path: workspaceReferenceOf(entry.resource)?.path ?? (options.isLinuxWorkspace?.value ? undefined : entry.resource.localReference?.path ?? entry.resource.sourcePath) },
              canRetry: entry.canRetry,
              imageLabel: imageLabels.value.get(id),
              previewUrl: resolveComposerResourcePreviewUrl(entry.resource),
              textPreview: entry.resource.state === 'ready' && isPastedTextResource(entry.resource),
              textLineCount: pastedText.lineCount(id),
            }
          : undefined
      })
    : [])

  function removeMaterial(material: BuddyInputMaterial) {
    const current = editor.value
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
    if (!current?.isEditable || options.isSending.value || historyPastePending.value || resourceReedit.value)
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

  async function resolveSource(source: BuddyComposerSource): Promise<string | null> {
    if (options.isSending.value)
      return null
    const session = editingSession
    const resourceId = await options.selectSource(source)
    return session === editingSession && !options.isSending.value ? resourceId : null
  }

  function resolveOption(option: ChatPromptContextOption): Promise<string | null> {
    if (option.resourceId) {
      const resource = resourceById.value.get(option.resourceId)?.resource
      return Promise.resolve(resource?.draftId === options.draftId.value && resource.state === 'ready' && resourceIds.value.includes(resource.resourceId) ? resource.resourceId : null)
    }
    return option.source ? resolveSource(option.source) : Promise.resolve(null)
  }

  function attachFiles(files: readonly File[], placement: 'panel' | 'both', origin: 'file' | 'clipboard' = 'file') {
    const current = editor.value
    if (!current?.isEditable || options.isSending.value || historyPastePending.value)
      return
    insertChatComposerResources(current, options.beginImport(files, origin), placement)
  }

  function removeResource(resourceId: string) {
    const current = editor.value
    if (!current)
      return false
    return removeChatComposerResource(current, resourceId)
  }

  function mentionActor(reference: BuddyActorReference) {
    const current = editor.value
    if (!current || !current.isEditable || options.isSending.value)
      return false
    const position = current.state.selection.to
    if (!insertChatComposerActorReference(current, reference, { from: position, to: position }))
      return false
    query.closeSuggestions()
    current.commands.focus()
    return true
  }

  function selectSuggestions(fileOptions: ChatPromptContextOption[]) {
    const currentEditor = editor.value
    const trigger = query.activeTrigger.value
    if (!currentEditor || !currentEditor.isEditable || options.isSending.value || !trigger || trigger.kind !== 'mention' || fileOptions.length < 2)
      return
    const range = composerInsertRange(currentEditor, trigger)
    query.activeTrigger.value = null
    void insertResolvedChatComposerResources(currentEditor, range, async () => {
      const ids: string[] = []
      for (const option of fileOptions) {
        if (option.kind !== 'file')
          continue
        const resourceId = await resolveOption(option)
        if (resourceId)
          ids.push(resourceId)
      }
      return ids
    }, !reeditRangeActive(range))
  }

  function selectSuggestion(option: ChatPromptContextOption | undefined, action: 'complete' | 'select' = 'select') {
    const currentEditor = editor.value
    const trigger = query.activeTrigger.value
    if (!currentEditor || !currentEditor.isEditable || options.isSending.value || !trigger || !option)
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
    query.activeTrigger.value = null
    if (option.kind === 'file') {
      const reedit = resourceReedit.value
      if (reedit && range.from === reedit.from && range.to === reedit.to && reeditMatchesOption(option, reedit) && replaceChatComposerRangeWithResourceChip(currentEditor, range, reedit.resourceId))
        return
      void insertResolvedChatComposerResource(currentEditor, range, () => resolveOption(option), !reeditRangeActive(range))
      return
    }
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
    const reference = composerReferencePath(path, query.contextOptions.value.directory?.workingDirectory)
    const completion = reference === '.' ? '' : `${reference.replace(/[\\/]+$/u, '')}/`
    const text = /[\s"\\]/u.test(completion) ? `@${JSON.stringify(completion).slice(0, -1)}` : `@${completion}`
    const range = composerInsertRange(currentEditor, trigger)
    currentEditor.chain().focus().insertContentAt(range, { type: 'text', text }).run()
  }

  async function selectPanelSource(option: ChatPromptContextOption): Promise<boolean> {
    const currentEditor = editor.value
    if (!currentEditor || !currentEditor.isEditable || options.isSending.value || option.kind !== 'file')
      return false
    const resourceId = await resolveOption(option)
    if (!resourceId || options.isSending.value)
      return false
    return insertChatComposerResources(currentEditor, [resourceId], 'panel')
  }

  function startResourceReedit(resourceId: string, position: number, retryDirectory = true): boolean {
    const current = editor.value
    if (!current || current.isDestroyed || !current.isEditable || options.isSending.value || historyPastePending.value)
      return false
    const info = resourceReeditPath(resourceId)
    if (!info)
      return false
    const node = current.state.doc.nodeAt(position)
    if (!node || node.type.name !== 'chatResourceReference')
      return false
    const entry = resourceById.value.get(resourceId)
    if (retryDirectory && entry && workspaceReferenceOf(entry.resource) && !query.contextOptions.value.directory?.workingDirectory) {
      const originalDoc = current.state.doc
      void query.loadContextOptions('').then(() => {
        const next = editor.value
        if (next && next.state.doc === originalDoc && !resourceReedit.value)
          startResourceReedit(resourceId, position, false)
      })
      return true
    }
    const text = composerReferenceInput(info.reference)
    const before = current.state.doc.textBetween(0, position, '\n', '\n')
    const trigger = findChatComposerTrigger(`${before}${text}`, options.chineseInputTriggers.value)
    if (trigger?.kind !== 'mention' || trigger.query !== info.reference)
      return false
    if (!expandChatComposerResourceReference(current, position, text))
      return false
    resourceReedit.value = {
      absolutePath: info.absolutePath,
      directory: info.directory,
      expandedText: text,
      from: position,
      reference: info.reference,
      resourceId,
      to: position + text.length,
    }
    return true
  }

  function resourceReeditPath(resourceId: string): { absolutePath: string, directory: boolean, reference: string } | null {
    const entry = resourceById.value.get(resourceId)
    if (!entry)
      return null
    const resource = entry.resource
    if (resource.state !== 'ready' || resource.draftId !== options.draftId.value)
      return null
    const workspace = workspaceReferenceOf(resource)
    const local = localReferenceOf(resource) ?? resource.localReference
    const directory = resource.kind === 'directory' || workspace?.kind === 'directory' || local?.kind === 'directory'
    const absolutePath = workspace?.path ?? (options.isLinuxWorkspace?.value ? undefined : local?.path ?? resource.sourcePath)
    if (!absolutePath)
      return null
    const relative = composerReferencePath(absolutePath, query.contextOptions.value.directory?.workingDirectory)
    const reference = directory
      ? (relative === '.' ? '' : `${relative.replace(/[\\/]+$/u, '')}/`)
      : relative
    return { absolutePath, directory, reference }
  }

  function composerReferenceInput(reference: string): string {
    if (!reference)
      return '@'
    return /[\s"\\]/u.test(reference) ? `@${JSON.stringify(reference).slice(0, -1)}` : `@${reference}`
  }

  function composerInsertRange(currentEditor: Editor, trigger: ChatComposerTrigger): { from: number, to: number } {
    const state = resourceReedit.value
    const { selection } = currentEditor.state
    if (state && selection.empty && selection.from >= state.from && selection.from <= state.to)
      return { from: state.from, to: state.to }
    const to = selection.from
    return { from: Math.max(1, to - (trigger.rawQuery ?? trigger.query).length - 1), to }
  }

  function reeditRangeActive(range: { from: number, to: number }): boolean {
    const state = resourceReedit.value
    return Boolean(state && state.from === range.from && state.to === range.to)
  }

  function reeditMatchesOption(option: ChatPromptContextOption, state: ChatComposerResourceReedit): boolean {
    if (option.resourceId)
      return option.resourceId === state.resourceId
    if ((option.entryKind === 'directory') !== state.directory)
      return false
    return Boolean(option.path) && sameComposerPath(option.path!, state.absolutePath)
  }

  function sameComposerPath(left: string, right: string): boolean {
    const normalize = (path: string) => path.replaceAll('\\', '/').replace(/\/+$/u, '')
    const a = normalize(left)
    const b = normalize(right)
    return /^(?:[a-z]:|\/\/)/iu.test(a)
      ? a.toLocaleLowerCase() === b.toLocaleLowerCase()
      : a === b
  }

  function trackResourceReeditTransaction({ transaction }: { transaction: Transaction }) {
    const state = resourceReedit.value
    if (!state || !transaction.docChanged)
      return
    const from = transaction.mapping.map(state.from, -1)
    const to = transaction.mapping.map(state.to, 1)
    const next = from < to ? transaction.doc.resolve(from).nodeAfter : null
    if (!next || next.type.name === 'chatResourceReference') {
      resourceReedit.value = null
      return
    }
    resourceReedit.value = { ...state, from, to }
  }

  // Leaving the expanded path text by mouse, Home/End or any other selection change restores the original reference.
  function handleResourceReeditSelectionUpdate() {
    const state = resourceReedit.value
    const current = editor.value
    if (!state || !current)
      return
    const { selection } = current.state
    if (selection.from >= state.from && selection.to <= state.to)
      return
    endResourceReedit('restore')
  }

  function endResourceReedit(mode: 'restore' | 'discard', caret: 'before' | 'after' = 'after'): boolean {
    const state = resourceReedit.value
    if (!state)
      return false
    resourceReedit.value = null
    query.closeSuggestions()
    const current = editor.value
    if (mode === 'discard' || !current || current.isDestroyed)
      return true
    return replaceChatComposerRangeWithResourceChip(current, { from: state.from, to: state.to }, state.resourceId, caret)
  }

  function confirmResourceReeditOriginal(): boolean {
    const state = resourceReedit.value
    const current = editor.value
    if (!state || !current)
      return false
    if (current.state.doc.textBetween(state.from, state.to, '', '') !== state.expandedText)
      return false
    resourceReedit.value = null
    query.closeSuggestions()
    return replaceChatComposerRangeWithResourceChip(current, { from: state.from, to: state.to }, state.resourceId)
  }

  function handleResourceReeditKeydown(event: KeyboardEvent): boolean {
    const state = resourceReedit.value
    if (!state)
      return false
    if (event.isComposing || event.keyCode === 229)
      return false
    if (event.key === 'Escape') {
      event.preventDefault()
      endResourceReedit('restore')
      return true
    }
    if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight') && !event.altKey && !event.shiftKey && !event.ctrlKey && !event.metaKey) {
      const current = editor.value
      if (!current)
        return false
      const { selection } = current.state
      if (selection.empty && event.key === 'ArrowLeft' && selection.from <= state.from) {
        event.preventDefault()
        endResourceReedit('restore', 'before')
        return true
      }
      if (selection.empty && event.key === 'ArrowRight' && selection.from >= state.to) {
        event.preventDefault()
        endResourceReedit('restore', 'after')
        return true
      }
    }
    if (!shouldSubmitChatComposerKey(event))
      return false
    const current = editor.value
    if (!current)
      return false
    const { selection } = current.state
    if (!selection.empty || selection.from < state.from || selection.from > state.to) {
      event.preventDefault()
      endResourceReedit('restore')
      return true
    }
    if (!query.selectedSuggestionKeys.value.size && confirmResourceReeditOriginal()) {
      event.preventDefault()
      return true
    }
    if (query.activeTrigger.value?.kind !== 'mention' || !query.suggestions.value.length) {
      event.preventDefault()
      return true
    }
    return false
  }

  return {
    pasteIssueMessage,
    materials,
    removeMaterial,
    activeSuggestionIndex: query.activeSuggestionIndex,
    activeTrigger: query.activeTrigger,
    attachFiles,
    canSubmit,
    isLocalCommand,
    closeSuggestions: query.closeSuggestions,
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
      removeChatComposerQuote(editor.value, 'resource', id)
    },
    sessionReferences,
    addQuote: (quote: BuddyMessageQuote) => addChatComposerQuote(options.isSending.value ? undefined : editor.value, quote),
    removeQuote: (id: string) => removeChatComposerQuote(editor.value, 'message', id),
    removeSessionReference(id: string) {
      const current = editor.value
      if (!current)
        return false
      return removeChatComposerSessionReference(current, id)
    },
    removeResource,
    removePanelResource: (id: string) => editor.value && removeChatComposerPanelResource(editor.value, id),
    pastedText,
    selectPanelSource,
    selectSuggestion,
    selectedSuggestionKeys: query.selectedSuggestionKeys,
    submit,
    sourceOptions: query.sourceOptions,
    suggestions: query.suggestions,
  }
}
