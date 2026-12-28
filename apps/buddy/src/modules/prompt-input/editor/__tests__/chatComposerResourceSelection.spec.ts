// @vitest-environment jsdom
import type { Editor } from '@tiptap/core'
import { createBuddyUserContent } from '@buddy-shared/conversation/buddyUserContent'
import { Editor as TiptapEditor } from '@tiptap/core'
import { undoDepth } from '@tiptap/pm/history'
import { NodeSelection, TextSelection } from '@tiptap/pm/state'
import StarterKit from '@tiptap/starter-kit'
import { afterEach, describe, expect, it } from 'vitest'
import { ChatComposerActorReference } from '../../editor/chatComposerActorEditing'
import {
  ChatComposerDocument,
  ChatComposerPromptDirective,
  ChatComposerResourceReference,
  expandChatComposerResourceReference,
  findAdjacentChatComposerResourceReference,
  insertChatComposerResources,
  moveChatComposerResourceSelection,
  replaceChatComposerRangeWithResources,
  restoreChatComposerState,
  skipChatComposerResourceSelection,
} from '../../editor/chatComposerResourceEditing'
import { ChatComposerSessionReference } from '../../editor/chatComposerSessionEditing'
import { userContentToChatComposerDocument } from '../../model/chatComposerDocument'
import { getChatComposerResourceIds } from '../../model/chatComposerResourceReferences'

const editors: Editor[] = []
afterEach(() => {
  for (const editor of editors.splice(0))
    editor.destroy()
})

function createEditor() {
  const editor = new TiptapEditor({
    content: userContentToChatComposerDocument(createBuddyUserContent()),
    extensions: [
      StarterKit.configure({ document: false }),
      ChatComposerDocument,
      ChatComposerResourceReference.configure({
        resourcePresentation: id => ({
          iconName: 'file',
          iconUrl: '',
          label: `${id}.txt`,
          text: `@${id}.txt`,
        }),
      }),
      ChatComposerPromptDirective,
      ChatComposerSessionReference,
      ChatComposerActorReference,
    ],
  })
  editors.push(editor)
  return editor
}

describe('chatComposer resource keyboard selection (R-13)', () => {
  it('selects an adjacent chip with ArrowLeft/Right for re-edit', () => {
    const editor = createEditor()
    editor.commands.insertContent('before')
    insertChatComposerResources(editor, ['notes'], 'inline')
    editor.commands.insertContent(' after')
    // Place caret after the chip (before " after")
    const chipPos = 1 + 'before'.length
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, chipPos + 1)))
    expect(moveChatComposerResourceSelection(editor, -1)).toBe(true)
    expect(editor.state.selection).toBeInstanceOf(NodeSelection)
    expect((editor.state.selection as NodeSelection).node.attrs.resourceId).toBe('notes')
  })

  it('skips the chip with Ctrl+Arrow without entering NodeSelection', () => {
    const editor = createEditor()
    editor.commands.insertContent('before')
    insertChatComposerResources(editor, ['notes'], 'inline')
    editor.commands.insertContent(' after')
    const afterChip = 1 + 'before'.length + 1
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, afterChip)))
    expect(skipChatComposerResourceSelection(editor, -1)).toBe(true)
    expect(editor.state.selection).toBeInstanceOf(TextSelection)
    expect(editor.state.selection.from).toBeLessThanOrEqual(1 + 'before'.length)
  })

  it('exits a selected chip with Ctrl+Arrow to adjacent text', () => {
    const editor = createEditor()
    editor.commands.insertContent('x')
    insertChatComposerResources(editor, ['notes'], 'inline')
    const chipPos = 2
    editor.view.dispatch(editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, chipPos)))
    expect(skipChatComposerResourceSelection(editor, 1)).toBe(true)
    expect(editor.state.selection).toBeInstanceOf(TextSelection)
  })
})

describe('chatComposer resource re-edit actions', () => {
  it('finds only an adjacent resource chip and skips whitespace between it and the caret', () => {
    const editor = createEditor()
    editor.commands.insertContent('before ')
    insertChatComposerResources(editor, ['notes'], 'inline')
    editor.commands.insertContent(' ')
    const chipPos = 1 + 'before '.length
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, chipPos + 2)))
    expect(findAdjacentChatComposerResourceReference(editor, -1)).toEqual({ position: chipPos, resourceId: 'notes' })
    editor.view.dispatch(editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, chipPos)))
    expect(findAdjacentChatComposerResourceReference(editor, -1)).toBeNull()
  })

  it('restores the original editor state before replacing a chip as a single undoable edit', () => {
    const editor = createEditor()
    editor.commands.insertContent('before ')
    insertChatComposerResources(editor, ['notes'], 'inline')
    editor.commands.insertContent(' after')
    const chipPos = 1 + 'before '.length
    const initial = editor.state
    expect(expandChatComposerResourceReference(editor, chipPos, '@docs/notes.txt')).toBe(true)
    expect(undoDepth(editor.state)).toBe(undoDepth(initial))
    expect(editor.getText()).toBe('before @docs/notes.txt after')
    expect(editor.state.selection.from).toBe(chipPos + '@docs/notes.txt'.length)
    expect(getChatComposerResourceIds(editor.getJSON())).toEqual([])

    restoreChatComposerState(editor, initial)
    expect(replaceChatComposerRangeWithResources(editor, { from: chipPos, to: chipPos + 1 }, ['first', 'second'])).toBe(true)
    expect(editor.getText()).toBe('before @first.txt@second.txt after')
    expect(editor.commands.undo()).toBe(true)
    expect(editor.state.doc.eq(initial.doc)).toBe(true)
    expect(editor.commands.redo()).toBe(true)
    expect(getChatComposerResourceIds(editor.getJSON())).toEqual(['first', 'second'])
  })
})
