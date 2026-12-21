// @vitest-environment jsdom
import type { BuddyInlineNodeV1, BuddyUserContentV1 } from '@buddy-shared/conversation/buddyUserContent'
import { BUDDY_ATTACHMENT_COUNT_LIMIT } from '@buddy-shared/conversation/attachmentPolicy'
import { BUDDY_QUOTE_COUNT_LIMIT, BUDDY_QUOTE_TEXT_LIMIT, createBuddyUserContent } from '@buddy-shared/conversation/buddyUserContent'
import { Editor } from '@tiptap/core'
import { undoDepth } from '@tiptap/pm/history'
import { Plugin } from '@tiptap/pm/state'
import StarterKit from '@tiptap/starter-kit'
import { afterEach, describe, expect, it } from 'vitest'
import { chatComposerDocumentToUserContent, userContentToChatComposerDocument } from '@/modules/prompt-input'
import { ChatComposerActorReference, ChatComposerDocument, ChatComposerPromptDirective, ChatComposerQuoteReference, ChatComposerResourceClipboard, ChatComposerResourceReference, ChatComposerSessionReference } from '@/modules/prompt-input/ui'
import { captureHistoryPasteTarget } from '../insertHistoryInput'

const editors: Editor[] = []
afterEach(() => editors.splice(0).forEach(editor => editor.destroy()))

function makeEditor(content: BuddyUserContentV1, rejectedIds: ReadonlySet<string> = new Set()) {
  const editor = new Editor({
    content: userContentToChatComposerDocument(content),
    extensions: [
      StarterKit.configure({ document: false }),
      ChatComposerDocument,
      ChatComposerResourceReference,
      ChatComposerSessionReference,
      ChatComposerQuoteReference.configure({ label: reference => reference.quoteId }),
      ChatComposerPromptDirective,
      ChatComposerActorReference,
      ChatComposerResourceClipboard.configure({ draftId: () => 'draft', editorKey: () => 'editor', rejectedIds: () => rejectedIds }),
    ],
  })
  editors.push(editor)
  return editor
}

const message = { id: 'quote', text: 'quoted', source: { conversationId: 'c', branchId: 'b', messageId: 'm', role: 'user' as const, runId: null } }
const resource = { id: 'snapshot', text: 'snapshot', source: { kind: 'view' as const, title: 'Sheet', provider: 'example', target: { page: 1 } }, locator: { version: 2, data: { cells: ['A1'] } } }
const session = { id: 'session', title: 'Existing session' }
const parag = (...content: BuddyInlineNodeV1[]) => ({ type: 'paragraph' as const, content })
const txt = (text: string) => ({ type: 'text' as const, text })

describe('captured history paste', () => {
  it('replaces only the captured text and joins paragraphs, panel and reference metadata in one isolated undo event', () => {
    const initial: BuddyUserContentV1 = {
      version: 1,
      body: [parag(txt('L old R'), { type: 'session_ref', sessionId: session.id })],
      panelResourceIds: ['existing'],
      quotes: [message],
      sessionReferences: [session],
    }
    const editor = makeEditor(initial)
    editor.commands.setTextSelection(1)
    editor.commands.insertContent('!')
    editor.commands.setTextSelection({ from: 4, to: 7 })
    const before = editor.getJSON()
    const target = captureHistoryPasteTarget(editor)
    const nextSession = { id: 'new', title: 'New session' }
    const first = parag(txt('one'), { type: 'resource_ref', resourceId: 'rebound' }, { type: 'quote_ref', quoteKind: 'resource', quoteId: resource.id })
    const last = parag({ type: 'session_ref', sessionId: nextSession.id }, { type: 'quote_ref', quoteKind: 'message', quoteId: message.id }, txt('two'))
    expect(target.insert({
      version: 1,
      body: [first, parag(), last],
      panelResourceIds: ['new-panel', 'existing'],
      quotes: [message],
      resourceQuotes: [resource],
      sessionReferences: [nextSession],
    })).toBe(true)
    const after = editor.getJSON()
    expect(chatComposerDocumentToUserContent(after)).toEqual({
      ...initial,
      panelResourceIds: ['existing', 'new-panel'],
      resourceQuotes: [resource],
      sessionReferences: [nextSession, session],
      body: [parag(txt('!L one'), ...first.content.slice(1)), parag(), parag(...last.content.slice(0, -1), txt('two R'), { type: 'session_ref', sessionId: session.id })],
    })
    expect(target.insertText('duplicate')).toBe(false)
    editor.commands.insertContent('?')
    expect(editor.commands.undo()).toBe(true)
    expect(editor.getJSON()).toEqual(after)
    expect(editor.commands.undo()).toBe(true)
    expect(editor.getJSON()).toEqual(before)
    expect(editor.commands.redo()).toBe(true)
    expect(editor.getJSON()).toEqual(after)
  })

  it('maps both boundaries across edits and leaves a newer live selection on its own text', () => {
    const editor = makeEditor(createBuddyUserContent('abcXYZdef'))
    editor.commands.setTextSelection({ from: 4, to: 7 })
    const target = captureHistoryPasteTarget(editor)
    editor.view.dispatch(editor.state.tr.insertText('>', 7).insertText('<', 4))
    editor.commands.setTextSelection({ from: 9, to: 12 })
    expect(target.insertText('  <b>\r\n\t\n')).toBe(true)
    expect(editor.getText()).toBe('abc<  <b>\n\t\n>def')
    const { from, to } = editor.state.selection
    expect(editor.state.doc.textBetween(from, to)).toBe('def')
  })

  it('keeps a pending paste ahead of typing at its captured cursor, without pulling back the new cursor', () => {
    const editor = makeEditor(createBuddyUserContent('ab'))
    editor.commands.setTextSelection(2)
    const target = captureHistoryPasteTarget(editor)
    editor.commands.insertContent('later')
    expect(target.insertText('paste')).toBe(true)
    expect(editor.getText()).toBe('apastelaterb')
    expect(editor.state.selection.from).toBe(12)
  })

  it('keeps two queued pastes at the same cursor in event order and ahead of later typing', () => {
    const editor = makeEditor(createBuddyUserContent('ab'))
    editor.commands.setTextSelection(2)
    const first = captureHistoryPasteTarget(editor)
    const second = captureHistoryPasteTarget(editor)
    editor.commands.insertContent('later')
    expect(first.insert(createBuddyUserContent('A'))).toBe(true)
    expect(second.insertText('B')).toBe(true)
    expect(editor.getText()).toBe('aABlaterb')
    expect(editor.state.selection.from).toBe(9)
    expect(editor.commands.undo()).toBe(true)
    expect(editor.getText()).toBe('aAlaterb')
  })

  it.each(['interior', 'identical-replacement', 'deleted-cursor', 'undo', 'appended-edit', 'disposed', 'destroyed'] as const)('does not write to a stale target: %s', (reason) => {
    const editor = makeEditor(createBuddyUserContent('abcXYZdef'))
    if (reason === 'appended-edit') {
      editor.registerPlugin(new Plugin({
        appendTransaction: (trs, _old, state) => trs.some(tr => tr.getMeta('edit-target')) ? state.tr.insertText('!', 6) : null,
      }))
    }
    editor.view.dispatch(editor.state.tr.insertText('!', 1))
    editor.commands.setTextSelection(reason === 'deleted-cursor' ? 6 : { from: 5, to: 8 })
    const target = captureHistoryPasteTarget(editor)
    const edit = {
      'interior': () => editor.view.dispatch(editor.state.tr.insertText('x', 6)),
      'identical-replacement': () => editor.view.dispatch(editor.state.tr.insertText('Y', 6, 7)),
      'deleted-cursor': () => editor.view.dispatch(editor.state.tr.delete(5, 8)),
      'undo': () => editor.commands.undo(),
      'appended-edit': () => editor.view.dispatch(editor.state.tr.setMeta('edit-target', true)),
      'disposed': () => target.dispose(),
      'destroyed': () => editor.destroy(),
    }
    edit[reason]()
    const before = editor.getJSON()
    expect(target.insert(createBuddyUserContent('history'))).toBe(false)
    expect(target.insertText('fallback')).toBe(false)
    expect(editor.getJSON()).toEqual(before)
  })

  it('replaces an all-document selection without touching existing panel materials', () => {
    const editor = makeEditor({ ...createBuddyUserContent('first\nsecond'), panelResourceIds: ['file'] })
    editor.commands.selectAll()
    const target = captureHistoryPasteTarget(editor)
    expect(target.insert(createBuddyUserContent('one\n\ntwo'))).toBe(true)
    expect(chatComposerDocumentToUserContent(editor.getJSON())).toEqual({ ...createBuddyUserContent('one\n\ntwo'), panelResourceIds: ['file'] })
    expect(editor.commands.undo()).toBe(true)
    expect(editor.state.doc.childCount).toBe(2)
  })

  it('reports a filtered transaction as a failure without consuming the target', () => {
    const editor = makeEditor(createBuddyUserContent('draft'))
    let locked = true
    editor.registerPlugin(new Plugin({ filterTransaction: tr => !tr.docChanged || !locked }))
    const target = captureHistoryPasteTarget(editor)
    expect(target.insertText('paste')).toBe(false)
    expect(editor.getText()).toBe('draft')
    locked = false
    expect(target.insertText('paste')).toBe(true)
    expect(editor.getText()).toBe('pastedraft')
  })

  it('attaches panel-only history without clearing the selected draft text', () => {
    const editor = makeEditor(createBuddyUserContent('keep'))
    editor.commands.setTextSelection({ from: 1, to: 5 })
    expect(captureHistoryPasteTarget(editor).insert({ ...createBuddyUserContent(), panelResourceIds: ['one'] })).toBe(true)
    expect(editor.state.doc.attrs.panelResourceIds).toEqual(['one'])
    expect(editor.getText()).toBe('keep')
    expect(editor.state.selection.to - editor.state.selection.from).toBe(4)
  })

  it('consumes an already-attached panel-only paste without a selection change, text fallback, or undo event', () => {
    const editor = makeEditor({ ...createBuddyUserContent('keep'), panelResourceIds: ['one'] })
    editor.commands.setTextSelection({ from: 1, to: 5 })
    const before = editor.state
    const target = captureHistoryPasteTarget(editor)
    expect(target.insert({ ...createBuddyUserContent(), panelResourceIds: ['one'] })).toBe(true)
    expect(target.insertText('@one')).toBe(false)
    expect(editor.state).toBe(before)
    expect(undoDepth(editor.state)).toBe(0)
  })

  it('preserves selected text when a legacy metadata-only paste materializes session tokens', () => {
    const editor = makeEditor(createBuddyUserContent('keep'))
    editor.commands.setTextSelection({ from: 1, to: 5 })
    expect(captureHistoryPasteTarget(editor).insert({ ...createBuddyUserContent(), sessionReferences: [session] })).toBe(true)
    expect(chatComposerDocumentToUserContent(editor.getJSON()).body).toEqual([parag(txt('keep'), { type: 'session_ref', sessionId: session.id })])
  })

  it.each(['message-conflict', 'resource-conflict', 'session-conflict', 'dangling', 'rejected', 'resource-limit', 'quote-limit', 'snapshot-size', 'session-limit'] as const)('rejects %s without partially writing and still permits literal fallback', (kind) => {
    const initial: BuddyUserContentV1 = { ...createBuddyUserContent('keep'), quotes: [message], resourceQuotes: [resource], sessionReferences: [session], panelResourceIds: ['existing'] }
    const editor = makeEditor(initial, new Set(['rejected']))
    editor.commands.setTextSelection(editor.state.doc.content.size - 1)
    const target = captureHistoryPasteTarget(editor)
    const base = { ...createBuddyUserContent('new'), panelResourceIds: ['new-panel'] }
    const pastes: Record<typeof kind, () => BuddyUserContentV1> = {
      'message-conflict': () => ({ ...base, quotes: [{ ...message, text: 'changed' }] }),
      'resource-conflict': () => ({ ...base, resourceQuotes: [{ ...resource, locator: { version: 2, data: [] } }] }),
      'session-conflict': () => ({ ...base, sessionReferences: [{ ...session, title: 'changed' }] }),
      'dangling': () => ({ ...base, body: [parag({ type: 'quote_ref', quoteKind: 'message', quoteId: message.id })] }),
      'rejected': () => ({ ...base, panelResourceIds: ['rejected'] }),
      'resource-limit': () => ({ ...base, body: [parag(...Array.from({ length: BUDDY_ATTACHMENT_COUNT_LIMIT }, (_, i) => ({ type: 'resource_ref' as const, resourceId: `r${i}` })))] }),
      'quote-limit': () => ({ ...base, quotes: Array.from({ length: BUDDY_QUOTE_COUNT_LIMIT }, (_, i) => ({ ...message, id: `q${i}` })) }),
      'snapshot-size': () => ({ ...base, quotes: Array.from({ length: 4 }, (_, i) => ({ ...message, id: `q${i}`, text: 'x'.repeat(BUDDY_QUOTE_TEXT_LIMIT) })) }),
      'session-limit': () => ({ ...base, sessionReferences: Array.from({ length: 16 }, (_, i) => ({ id: `s${i}`, title: 'session' })) }),
    }
    const before = editor.getJSON()
    expect(target.insert(pastes[kind]())).toBe(false)
    expect(editor.getJSON()).toEqual(before)
    expect(undoDepth(editor.state)).toBe(0)
    expect(target.insertText('  <literal>\r\n\t  ')).toBe(true)
    expect(editor.getText()).toContain('keep  <literal>\n\t  ')
    expect(editor.state.doc.attrs).toEqual(before.attrs)
    expect(editor.commands.undo()).toBe(true)
    expect(editor.getJSON()).toEqual(before)
  })
})
