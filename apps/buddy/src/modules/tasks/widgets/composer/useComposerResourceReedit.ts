import type { Editor } from '@tiptap/core'
import type { EditorState, Transaction } from '@tiptap/pm/state'
import type { ComposerInputResource } from '../../model/composer/composerFileInput'
import type { UseChatComposerOptions } from './typing'
import type { useChatComposerSuggestions } from './useChatComposerSuggestions'
import type { ChatPromptContextOption } from '@/modules/prompt-input'
import { composerReferencePath } from '@buddy-shared/conversation/composerReferencePath'
import { isHistoryTransaction } from '@tiptap/pm/history'
import { TextSelection } from '@tiptap/pm/state'
import { onScopeDispose, watch } from 'vue'
import { findChatComposerTrigger, shouldSubmitChatComposerKey } from '@/modules/prompt-input'
import { expandChatComposerResourceReference, replaceChatComposerRangeWithResources, restoreChatComposerState } from '@/modules/prompt-input/ui'
import { localReferenceOf, workspaceReferenceOf } from '../../model/composer/composerFileInput'

interface ResourceEdit {
  editor: Editor
  original: EditorState
  resourceId: string
  path: string
  directory: boolean
  from: number
  text: string
}

export function composerResourcePath(resource: ComposerInputResource, linux?: boolean) {
  return workspaceReferenceOf(resource)?.path ?? (linux ? undefined : localReferenceOf(resource)?.path ?? resource.sourcePath)
}

function composerReferenceInput(reference: string) {
  return /[\s"\\]/u.test(reference) ? `@${JSON.stringify(reference).slice(0, -1)}` : `@${reference}`
}

export function composerDirectoryInput(path: string, workingDirectory?: string) {
  const relative = composerReferencePath(path, workingDirectory)
  return composerReferenceInput(relative === '.' ? '' : `${relative.replace(/[\\/]+$/u, '')}/`)
}

export function useComposerResourceReedit(options: UseChatComposerOptions, query: ReturnType<typeof useChatComposerSuggestions>) {
  let current: ResourceEdit | undefined
  const { isReediting } = query

  watch([options.draftId, options.editorKey, options.isSending, () => options.composerReferenceReedit?.value, () => options.isLinuxWorkspace?.value], () => cancel(), { flush: 'sync' })
  onScopeDispose(() => {
    current = undefined
    isReediting.value = false
  })

  function start(editor: Editor, resourceId: string, from: number) {
    if (current || !options.composerReferenceReedit?.value || !editor.isEditable || options.isSending.value)
      return false
    const resource = options.resources.value.find(entry => entry.resource.resourceId === resourceId)?.resource
    if (!resource || resource.state !== 'ready' || resource.draftId !== options.draftId.value)
      return false
    const path = composerResourcePath(resource, options.isLinuxWorkspace?.value)
    if (!path)
      return false
    const workspace = workspaceReferenceOf(resource)
    const directory = resource.kind === 'directory' || workspace?.kind === 'directory' || localReferenceOf(resource)?.kind === 'directory'
    const edit = { editor, original: editor.state, resourceId, path, directory, from, text: '' }
    current = edit
    isReediting.value = true
    if (workspace && !query.contextOptions.value.directory?.workingDirectory)
      void query.loadContextOptions('').then(() => expand(edit))
    else
      expand(edit)
    return true
  }

  function expand(edit: ResourceEdit) {
    if (current !== edit || edit.editor.isDestroyed)
      return
    const root = query.contextOptions.value.directory?.workingDirectory
    edit.text = edit.directory ? composerDirectoryInput(edit.path, root) : composerReferenceInput(composerReferencePath(edit.path, root))
    if (!expandChatComposerResourceReference(edit.editor, edit.from, edit.text))
      cancel()
  }

  function range() {
    if (!current?.text)
      return null
    const { editor, from, original } = current
    return { from, to: from + 1 + editor.state.doc.content.size - original.doc.content.size }
  }

  function text() {
    const span = range()
    return span && current ? current.editor.state.doc.textBetween(span.from, span.to, '\n', '\n') : ''
  }

  function trigger() {
    const match = findChatComposerTrigger(text())
    return match?.kind === 'mention' ? match : null
  }

  function cancel(caret: 'before' | 'after' = 'after') {
    const edit = current
    if (!edit)
      return
    current = undefined
    query.closeSuggestions()
    isReediting.value = false
    const { editor, from, original } = edit
    if (!edit.text || editor.isDestroyed)
      return
    const selection = TextSelection.create(original.doc, caret === 'before' ? from : from + 1)
    restoreChatComposerState(editor, original.apply(original.tr.setSelection(selection)))
  }

  function confirm(resourceIds: readonly string[]) {
    const edit = current
    cancel()
    if (!edit || !resourceIds.length || (resourceIds.length === 1 && resourceIds[0] === edit.resourceId))
      return
    replaceChatComposerRangeWithResources(edit.editor, { from: edit.from, to: edit.from + 1 }, resourceIds)
  }

  function originalId(option: ChatPromptContextOption) {
    if (!current || option.resourceId || !option.path || (option.entryKind === 'directory') !== current.directory)
      return
    if (composerReferencePath(option.path, current.path) === '.')
      return current.resourceId
  }

  function isolate(transaction: Transaction) {
    if (current?.text && transaction.docChanged)
      transaction.setMeta('addToHistory', false).setMeta('preventUpdate', true)
  }

  function track(transaction: Transaction) {
    if (!current)
      return
    const span = range()
    if (!span) {
      if (transaction.docChanged || !current.editor.state.selection.eq(current.original.selection))
        cancel()
      return
    }
    const { selection, doc } = current.editor.state
    if (isHistoryTransaction(transaction) || selection.from < span.from || selection.to > span.to || span.to > doc.content.size)
      cancel(selection.from < span.from ? 'before' : 'after')
  }

  function handleKeydown(event: KeyboardEvent) {
    if (!current)
      return false
    const modifier = event.ctrlKey || event.metaKey
    const span = range()
    const { selection } = current.editor.state
    if (event.key === 'Escape' || (modifier && ['z', 'y'].includes(event.key.toLowerCase()))) {
      cancel()
    }
    else if (span && selection.empty && !event.altKey && !event.shiftKey && event.key === 'ArrowLeft' && (modifier || selection.from <= span.from)) {
      cancel('before')
    }
    else if (span && selection.empty && !event.altKey && !event.shiftKey && event.key === 'ArrowRight' && (modifier || selection.to >= span.to)) {
      cancel()
    }
    else if (shouldSubmitChatComposerKey(event)) {
      if (span && text() === current.text && !query.selectedSuggestionKeys.value.size && !query.navigated)
        cancel()
      else if (span && selection.empty && query.activeTrigger.value?.kind === 'mention' && query.suggestions.value.length)
        return false
    }
    else {
      return false
    }
    event.preventDefault()
    return true
  }

  return {
    start,
    cancel,
    confirm,
    originalId,
    handleKeydown,
    range,
    trigger,
    isolate,
    track,
    get current() { return current },
  }
}
