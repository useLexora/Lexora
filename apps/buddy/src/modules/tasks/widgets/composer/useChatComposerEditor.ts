import type { BuddyResourceQuote } from '@buddy-shared/conversation/buddyUserContent'
import type { JSONContent } from '@tiptap/core'
import type { ChatComposerEditorOptions } from './typing'
import type { useComposerResourceReedit } from './useComposerResourceReedit'
import type { BuddyI18nKey } from '@/i18n/buddyI18n'
import { resolveBuddyQuoteReference } from '@buddy-shared/conversation/buddyInputMaterial'
import { appendBuddyResourceQuote } from '@buddy-shared/conversation/buddyUserContent'
import { Extension } from '@tiptap/core'
import Placeholder from '@tiptap/extension-placeholder'
import { EditorState, NodeSelection, Plugin } from '@tiptap/pm/state'
import StarterKit from '@tiptap/starter-kit'
import { useEditor } from '@tiptap/vue-3'
import { computed, nextTick, onScopeDispose, shallowRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { chatComposerDocumentToUserContent, createChatComposerContentFromText, findChatComposerTrigger, getChatComposerResourceIds, serializeChatComposerContent, shouldSubmitChatComposerKey } from '@/modules/prompt-input'
import { CHAT_COMPOSER_CLIPBOARD_TYPE, ChatComposerActorReference, ChatComposerDocument, ChatComposerPromptDirective, ChatComposerQuoteReference, ChatComposerResourceClipboard, ChatComposerResourceReference, ChatComposerSessionReference, dispatchComposerEdit, moveChatComposerResourceSelection, replaceChatComposerDocument, restoreChatComposerState, skipChatComposerResourceSelection } from '@/modules/prompt-input/ui'
import { useContentWindowScope } from '@/platform/desktop/useContentWindowScope'
import { resolveFileIcon } from '@/shared/ui/file-icon'
import { readReferenceClipboard } from '@/shared/ui/selection/referenceClipboard'
import { getChatImageLabels } from '../../model/attachments/chatAttachmentView'
import { shouldAttachPastedText } from '../../model/composer/pastedText'
import { inputMaterialLabel } from '../../model/materials/inputMaterialView'
import { parseSessionReferenceClipboard } from '../../model/sessionReferenceClipboard'
import { useChatHistoryPaste } from './useChatHistoryPaste'
import { composerResourcePath } from './useComposerResourceReedit'

export function useChatComposerEditor(options: ChatComposerEditorOptions, reedit: ReturnType<typeof useComposerResourceReedit>) {
  const { t } = useBuddyI18n(options.language)
  const contentJSON = shallowRef(resolveComposerContent(options.composerContent.value, options.draft.value))
  const serializedContent = computed(() => serializeChatComposerContent(contentJSON.value))
  const resourceById = computed(() => new Map(options.resources.value.map(entry => [entry.resource.resourceId, entry.resource])))
  const imageLabels = computed(() => getChatImageLabels(getChatComposerResourceIds(contentJSON.value)
    .flatMap(id => resourceById.value.get(id) ?? [])))
  const pasteIssue = shallowRef<BuddyI18nKey | null>(null)
  const pasteIssueMessage = computed(() => pasteIssue.value ? t(pasteIssue.value) : null)
  const historyPaste = useChatHistoryPaste(options, (pastedText) => {
    pasteIssue.value = pastedText ? 'desktop.chat.historyPasteTextOnly' : 'desktop.chat.historyPasteInterrupted'
  })
  watch([options.draftId, options.editorKey], () => {
    pasteIssue.value = null
  }, { flush: 'sync' })
  const isComposing = shallowRef(false)
  let isHydrating = false

  const { ownerDocument } = useContentWindowScope()
  const editor = useEditor({
    element: ownerDocument.value.createElement('div'),
    content: contentJSON.value,
    extensions: [
      Extension.create({
        name: 'composerInputGuard',
        addProseMirrorPlugins: () => [new Plugin({
          filterTransaction(transaction) {
            return !options.isSending.value || isHydrating || !transaction.docChanged
          },
        })],
      }),
      StarterKit.configure({
        document: false,
        bold: false,
        italic: false,
        underline: false,
        blockquote: false,
        bulletList: false,
        code: false,
        codeBlock: false,
        heading: false,
        horizontalRule: false,
        link: false,
        listItem: false,
        orderedList: false,
        strike: false,
      }),
      Placeholder.configure({ placeholder: () => t('chat.composerPlaceholder') }),
      ChatComposerPromptDirective,
      ChatComposerDocument,
      ChatComposerResourceReference.configure({
        resourcePresentation: (id) => {
          const resource = resourceById.value.get(id)
          const name = resource?.name ?? 'file'
          const imageLabel = imageLabels.value.get(id)
          const iconName = resolveFileIcon(name)
          return {
            iconName,
            iconUrl: '',
            isImage: Boolean(imageLabel),
            label: imageLabel ?? `@${name}`,
            text: imageLabel ?? `@${name}`,
            title: resource && composerResourcePath(resource, options.isLinuxWorkspace?.value),
          }
        },
      }),
      ChatComposerSessionReference,
      ChatComposerQuoteReference.configure({
        label: (reference) => {
          const material = resolveBuddyQuoteReference(chatComposerDocumentToUserContent(contentJSON.value), reference)
          return `@${material && material.kind !== 'resource' ? inputMaterialLabel(material, options.language.value) : t('desktop.chat.quoteSelection')}`
        },
      }),
      ChatComposerActorReference,
      ChatComposerResourceClipboard.configure({
        draftId: () => options.draftId.value,
        editorKey: () => options.editorKey.value,
        rejectedIds: options.rejectedResourceIds,
      }),
    ],
    editorProps: {
      attributes: () => ({
        'aria-label': t('desktop.chat.messageInput'),
        'aria-readonly': String(options.isSending.value),
        'class': 'desktop-chat-composer__prosemirror',
        'data-lexora-composer': '',
        'spellcheck': 'false',
      }),
      handleKeyDown: (_view, event) => handleEditorKeydown(event),
      handleClickOn: (_view, _position, node, _nodePosition, _event, direct) => {
        if (direct && node.type.name === 'chatResourceReference')
          options.onLocateResource?.(node.attrs.resourceId)
        if (direct && node.type.name === 'chatQuoteReference')
          options.onLocateQuote?.({ type: 'quote_ref', quoteId: node.attrs.quoteId, quoteKind: node.attrs.quoteKind })
        return false
      },
      handleDOMEvents: {
        contextmenu: (view, event) => {
          const current = editor.value
          if (!current || isComposing.value || historyPaste.pending.value || event.defaultPrevented)
            return false
          const chip = (event.target as Element).closest<HTMLElement>('[data-type="chat-resource-reference"]')
          if (!chip || !reedit.openMenu(current, view.posAtDOM(chip, 0), event.clientX, event.clientY))
            return false
          event.preventDefault()
          return true
        },
        beforeinput: blockPendingInput,
        paste: (view, event) => {
          if (blockPendingInput(view, event))
            return true
          if (!view.editable || view.composing)
            return false
          return handleEditorPaste(event)
        },
        drop: (view, event) => {
          reedit.cancel()
          return blockPendingInput(view, event)
        },
        compositionend: () => {
          isComposing.value = false
          queueMicrotask(refreshActiveTrigger)
          return false
        },
        compositionstart: () => {
          isComposing.value = true
          return false
        },
      },
    },
    onBlur: ({ event }) => {
      isComposing.value = false
      // A native browser authorization dialog can temporarily take window focus.
      if (!reedit.current && (!options.browserPickerPending.value || event.relatedTarget))
        options.onTrigger(null)
    },
    onTransaction: ({ transaction }) => {
      if (transaction.docChanged || transaction.selectionSet)
        reedit.cancel()
    },
    onFocus: refreshActiveTrigger,
    onSelectionUpdate: refreshActiveTrigger,
    onUpdate: ({ editor }) => {
      pasteIssue.value = null
      const nextContent = normalizeComposerContent(editor.getJSON())
      contentJSON.value = nextContent
      refreshActiveTrigger()
      if (!isHydrating)
        options.onUpdateContent(serializedContent.value.content, nextContent)
    },
  })

  let surface: HTMLElement | null = null
  let migration = 0
  onScopeDispose(() => migration++)
  watch(ownerDocument, () => {
    const current = editor.value
    if (!current)
      return
    reedit.cancel()
    const version = ++migration
    if (!surface) {
      surface = current.view.dom.parentElement
      current.unmount()
    }
    void nextTick(() => {
      if (surface && version === migration) {
        current.mount(surface)
        surface = null
      }
    })
  }, { flush: 'sync' })

  watch(options.isSending, () => {
    const current = editor.value
    if (current)
      current.view.updateState(current.state)
  })
  watch(() => [...options.rejectedResourceIds()], () => {
    reedit.cancel()
    const current = editor.value
    if (current)
      current.view.dispatch(current.state.tr)
  }, { flush: 'sync' })

  watch(
    [options.editorKey, options.draftId, options.draft, options.composerContent],
    ([editorKey, draftId, draft, composerContent], [previousEditorKey, previousDraftId]) => {
      const reset = editorKey !== previousEditorKey || draftId !== previousDraftId
      if (
        !reset && draft === serializedContent.value.content
        && JSON.stringify(composerContent) === JSON.stringify(contentJSON.value)
      ) {
        return
      }

      reedit.cancel()
      const nextContent = resolveComposerContent(composerContent, draft)
      const current = editor.value
      if (current) {
        const document = current.schema.nodeFromJSON(nextContent)
        const bodyChanged = !current.state.doc.content.eq(document.content)
        const panelResourceIds: string[] = current.state.doc.attrs.panelResourceIds
        const nextPanelResourceIds: string[] = document.attrs.panelResourceIds
        const panelChanged = panelResourceIds.length !== nextPanelResourceIds.length
          || panelResourceIds.some((id, index) => id !== nextPanelResourceIds[index])
        const quotesChanged = JSON.stringify(current.state.doc.attrs.quotes) !== JSON.stringify(document.attrs.quotes)
          || JSON.stringify(current.state.doc.attrs.resourceQuotes) !== JSON.stringify(document.attrs.resourceQuotes)
        const sessionReferencesChanged = JSON.stringify(current.state.doc.attrs.sessionReferences) !== JSON.stringify(document.attrs.sessionReferences)
        if (!reset && !bodyChanged && !panelChanged && !quotesChanged && !sessionReferencesChanged)
          return
      }

      isHydrating = true
      try {
        contentJSON.value = nextContent
        if (current) {
          const document = current.schema.nodeFromJSON(nextContent)
          const bodyChanged = !current.state.doc.content.eq(document.content)
          const transaction = current.state.tr
          if (bodyChanged)
            transaction.replaceWith(0, current.state.doc.content.size, document.content)
          transaction
            .setDocAttribute('panelResourceIds', document.attrs.panelResourceIds)
            .setDocAttribute('quotes', document.attrs.quotes)
            .setDocAttribute('resourceQuotes', document.attrs.resourceQuotes)
            .setDocAttribute('sessionReferences', document.attrs.sessionReferences)
          if (reset) {
            const nextState = EditorState.create({ doc: document, plugins: current.state.plugins })
            restoreChatComposerState(current, nextState, transaction)
          }
          else if (isQuoteInsertion(current.getJSON(), nextContent)) {
            replaceChatComposerDocument(current, chatComposerDocumentToUserContent(nextContent))
          }
          else {
            current.view.dispatch(transaction.setMeta('addToHistory', false))
          }
        }
        options.onTrigger(null)
      }
      finally {
        isHydrating = false
      }
    },
  )

  function blockPendingInput(_view: unknown, event: Event) {
    if (!options.isSending.value)
      return false
    event.preventDefault()
    return true
  }

  function handleEditorKeydown(event: KeyboardEvent) {
    if (isComposing.value || event.isComposing || event.keyCode === 229)
      return false
    if (options.isSending.value) {
      if (event.key === 'Enter') {
        event.preventDefault()
        return true
      }
      return false
    }
    if (editor.value && !historyPaste.pending.value && reedit.handleKeydown(editor.value, event)) {
      event.preventDefault()
      return true
    }
    const selection = editor.value?.state.selection
    if (options.onSuggestionKeydown(event))
      return true

    if (selection instanceof NodeSelection && selection.node.type.name === 'chatResourceReference' && shouldSubmitChatComposerKey(event)) {
      event.preventDefault()
      options.onLocateResource?.(selection.node.attrs.resourceId)
      return true
    }
    if (selection instanceof NodeSelection && selection.node.type.name === 'chatQuoteReference' && shouldSubmitChatComposerKey(event)) {
      event.preventDefault()
      options.onLocateQuote?.({ type: 'quote_ref', quoteId: selection.node.attrs.quoteId, quoteKind: selection.node.attrs.quoteKind })
      return true
    }

    if (
      (event.key === 'ArrowLeft' || event.key === 'ArrowRight')
      && !event.altKey
      && !event.shiftKey
      && editor.value
    ) {
      const direction = event.key === 'ArrowLeft' ? -1 as const : 1 as const
      const move = event.ctrlKey || event.metaKey ? skipChatComposerResourceSelection : moveChatComposerResourceSelection
      if (move(editor.value, direction)) {
        event.preventDefault()
        return true
      }
    }

    if (event.key === 'Enter' && event.shiftKey) {
      event.preventDefault()
      editor.value?.chain().focus().setHardBreak().scrollIntoView().run()
      return true
    }
    if (!shouldSubmitChatComposerKey(event))
      return false

    event.preventDefault()
    options.onSubmit()
    return true
  }

  function addResourceQuote(reference: BuddyResourceQuote, range?: { from: number, to: number }) {
    const current = editor.value
    if (!current || current.isDestroyed || !current.isEditable || options.isSending.value)
      return false
    const appended = appendBuddyResourceQuote(chatComposerDocumentToUserContent(current.getJSON()), reference)
    if (appended.result !== 'added') {
      if (appended.result === 'limit')
        pasteIssue.value = 'desktop.chat.quoteLimit'
      return appended.result
    }
    const transaction = current.state.tr.setDocAttribute('resourceQuotes', appended.content.resourceQuotes)
    const node = current.schema.nodes.chatQuoteReference!.create({ quoteId: reference.id, quoteKind: 'resource' })
    const change = range ? transaction.replaceWith(range.from, range.to, node) : transaction.replaceSelectionWith(node)
    return dispatchComposerEdit(current, change) ? 'added' : false
  }

  function handleEditorPaste(event: ClipboardEvent) {
    pasteIssue.value = null
    if (editor.value && historyPaste.handle(editor.value, event))
      return true
    const reference = readReferenceClipboard(event.clipboardData?.getData('text/html') ?? '')
    if (reference && addResourceQuote(reference)) {
      event.preventDefault()
      return true
    }
    const clipboardText = event.clipboardData?.getData('text/plain')
    if (clipboardText) {
      const parsed = parseSessionReferenceClipboard(clipboardText)
      if (parsed) {
        event.preventDefault()
        options.onPasteSessionReferences(parsed.references, parsed.text)
        return true
      }
    }
    const files = [...(event.clipboardData?.files ?? [])]
    if (files.length) {
      event.preventDefault()
      options.onPasteFiles(files)
      return true
    }
    if (options.pasteTextAsAttachment.value && clipboardText && !event.clipboardData?.getData(CHAT_COMPOSER_CLIPBOARD_TYPE) && shouldAttachPastedText(clipboardText)) {
      event.preventDefault()
      options.onPasteText(clipboardText)
      return true
    }
    return false
  }

  watch(options.chineseInputTriggers, refreshActiveTrigger)

  function refreshActiveTrigger() {
    if (isComposing.value || reedit.current)
      return
    const currentEditor = editor.value
    if (
      !currentEditor
      || options.isSending.value
      || !currentEditor.isFocused
      || !currentEditor.state.selection.empty
    ) {
      options.onTrigger(null)
      return
    }

    const { from } = currentEditor.state.selection
    options.onTrigger(findChatComposerTrigger(
      currentEditor.state.doc.textBetween(0, from, '\n', '\n'),
      options.chineseInputTriggers.value,
    ))
  }

  function showAttachmentIssue(issue: 'desktop.chat.attachmentLimit' | 'desktop.chat.attachmentImportFailed' | 'desktop.chat.mentionSessionLimit' | 'desktop.chat.mentionUnavailable' | 'desktop.chat.browserExpired') {
    pasteIssue.value = issue
  }

  return { contentJSON, editor, imageLabels, isComposing, serializedContent, pasteIssueMessage, showAttachmentIssue, addResourceQuote, historyPastePending: historyPaste.pending }
}

function resolveComposerContent(
  value: JSONContent,
  fallback: string,
): JSONContent {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as JSONContent
    : createChatComposerContentFromText(fallback)
}

function normalizeComposerContent(value: JSONContent): JSONContent {
  return JSON.parse(JSON.stringify(value)) as JSONContent
}

function isQuoteInsertion(previous: JSONContent, next: JSONContent): boolean {
  const before = chatComposerDocumentToUserContent(previous)
  const after = chatComposerDocumentToUserContent(next)
  const oldQuotes = new Set([
    ...(before.quotes ?? []).map(quote => `message:${quote.id}`),
    ...(before.resourceQuotes ?? []).map(quote => `resource:${quote.id}`),
  ])
  const added = new Set([
    ...(after.quotes ?? []).map(quote => `message:${quote.id}`),
    ...(after.resourceQuotes ?? []).map(quote => `resource:${quote.id}`),
  ].filter(key => !oldQuotes.has(key)))
  if (!added.size)
    return false
  const retained = {
    ...after,
    quotes: after.quotes?.filter(quote => !added.has(`message:${quote.id}`)),
    resourceQuotes: after.resourceQuotes?.filter(quote => !added.has(`resource:${quote.id}`)),
    body: after.body.map(paragraph => ({ ...paragraph, content: paragraph.content.filter(node => node.type !== 'quote_ref' || !added.has(`${node.quoteKind}:${node.quoteId}`)) })),
  }
  return JSON.stringify([before.body, before.panelResourceIds, before.quotes ?? [], before.resourceQuotes ?? [], before.sessionReferences ?? []]) === JSON.stringify([retained.body, retained.panelResourceIds, retained.quotes ?? [], retained.resourceQuotes ?? [], retained.sessionReferences ?? []])
}
