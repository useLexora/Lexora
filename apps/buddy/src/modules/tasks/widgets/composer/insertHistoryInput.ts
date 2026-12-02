import type { BuddyInlineNodeV1, BuddyMessageQuote, BuddyResourceQuote, BuddySessionReference, BuddyUserContentV1 } from '@buddy-shared/conversation/buddyUserContent'
import type { Editor, EditorEvents } from '@tiptap/core'
import type { Transaction } from '@tiptap/pm/state'
import { BUDDY_ATTACHMENT_COUNT_LIMIT } from '@buddy-shared/conversation/attachmentPolicy'
import { buddyUserContentV1Schema, getBuddyUserContentResourceIds } from '@buddy-shared/conversation/buddyUserContent'
import { sameReferenceJson } from '@buddy-shared/conversation/referenceMaterial'
import { isHistoryTransaction } from '@tiptap/pm/history'
import { Slice } from '@tiptap/pm/model'
import { Selection } from '@tiptap/pm/state'
import { ReplaceStep } from '@tiptap/pm/transform'
import { chatComposerDocumentToUserContent, userContentToChatComposerDocument } from '@/modules/prompt-input'
import { ChatComposerSessionReference, dispatchComposerEdit } from '@/modules/prompt-input/ui'

const HISTORY_PASTE_META = 'buddy-composer-history-paste'

export function captureHistoryPasteTarget(editor: Editor) {
  let active = !editor.isDestroyed && editor.isEditable
  let doc = editor.state.doc
  let { from, to } = editor.state.selection
  const original = doc.slice(from, to)

  function dispose() {
    active = false
    editor.off('transaction', track)
    editor.off('destroy', dispose)
  }

  function track({ transaction, appendedTransactions }: EditorEvents['transaction']) {
    for (const tr of [transaction, ...appendedTransactions]) {
      if (tr.before !== doc || isHistoryTransaction(tr))
        return dispose()
      for (const [i, map] of tr.mapping.maps.entries()) {
        let overlaps = false
        map.forEach((start, end) => {
          overlaps ||= start < to && end > from
        })
        if (overlaps)
          return dispose()
        const empty = from === to
        from = map.map(from, empty && !tr.getMeta(HISTORY_PASTE_META) ? -1 : 1)
        to = empty ? from : map.map(to, -1)
        const after = tr.docs[i + 1] ?? tr.doc
        if (!empty && !after.slice(from, to).eq(original))
          return dispose()
      }
      doc = tr.doc
    }
    if (doc !== editor.state.doc)
      dispose()
  }

  if (active) {
    editor.on('transaction', track)
    editor.on('destroy', dispose)
  }

  function insert(content: BuddyUserContentV1) {
    if (!active || editor.isDestroyed || !editor.isEditable || doc !== editor.state.doc)
      return false
    const state = editor.state
    let tr: Transaction
    try {
      tr = state.tr.setMeta(HISTORY_PASTE_META, true)
      const incoming = buddyUserContentV1Schema.parse(content)
      const document = editor.schema.nodeFromJSON(userContentToChatComposerDocument(incoming))
      const body = document.slice(1, document.content.size - 1)
      if (body.size) {
        const metadataOnly = incoming.body.length === 1 && !incoming.body[0]!.content.length
        const start = metadataOnly ? to : from
        const slice = doc.resolve(start).depth === 0 ? new Slice(document.content, 0, 0) : body
        tr.step(new ReplaceStep(start, to, slice))
        if (!metadataOnly && state.selection.from === from && state.selection.to === to)
          tr.setSelection(Selection.near(tr.doc.resolve(tr.mapping.map(to, 1)), -1))
      }
      mergeMaterials(tr, incoming)
      const result = chatComposerDocumentToUserContent(tr.doc.toJSON())
      if (getBuddyUserContentResourceIds(result).length > BUDDY_ATTACHMENT_COUNT_LIMIT)
        return false
      if (!tr.docChanged) {
        if (!incoming.panelResourceIds.length && !incoming.quotes?.length && !incoming.resourceQuotes?.length && !incoming.sessionReferences?.length)
          return false
        dispose()
        return true
      }
      // A composer plugin may reject the edit or prune a rejected resource. Neither is an atomic paste.
      const preview = state.applyTransaction(tr)
      if (!preview.transactions.includes(tr) || !preview.state.doc.eq(tr.doc))
        return false
    }
    catch {
      return false
    }
    if (!dispatchComposerEdit(editor, tr) || state === editor.state)
      return false
    dispose()
    return true
  }

  function insertText(text: string) {
    if (!text)
      return false
    const content: BuddyInlineNodeV1[] = []
    for (const [i, line] of text.split(/\r\n|\r|\n/u).entries()) {
      if (i)
        content.push({ type: 'hard_break' })
      if (line)
        content.push({ type: 'text', text: line })
    }
    return insert({ version: 1, body: [{ type: 'paragraph', content }], panelResourceIds: [] })
  }

  return { insert, insertText, dispose }
}

function mergeMaterials(tr: Transaction, incoming: BuddyUserContentV1) {
  const current = chatComposerDocumentToUserContent(tr.before.toJSON())
  const panel = [...new Set([...current.panelResourceIds, ...incoming.panelResourceIds])]
  if (panel.length !== current.panelResourceIds.length)
    tr.setDocAttribute('panelResourceIds', panel)
  for (const key of ['quotes', 'resourceQuotes'] as const) {
    if (!incoming[key]?.length)
      continue
    const merged = mergeById<BuddyMessageQuote | BuddyResourceQuote>(current[key], incoming[key])
    if (merged.size !== (current[key]?.length ?? 0))
      tr.setDocAttribute(key, [...merged.values()])
  }

  const sessions = mergeById(current.sessionReferences, incoming.sessionReferences)
  if (!sessions.size)
    return
  const ordered = new Map<string, BuddySessionReference>()
  tr.doc.descendants((node) => {
    if (node.type.name !== ChatComposerSessionReference.name)
      return
    const reference = sessions.get(node.attrs.sessionId)
    if (!reference || reference.title !== node.attrs.title)
      throw new Error('Conflicting session reference')
    ordered.set(reference.id, reference)
  })
  if (ordered.size < sessions.size) {
    const originallyInline = new Set(current.body.flatMap(paragraph => paragraph.content.flatMap(node => node.type === 'session_ref' ? [node.sessionId] : [])))
    for (const reference of current.sessionReferences ?? []) {
      if (!originallyInline.has(reference.id))
        ordered.set(reference.id, reference)
    }
  }
  const next = [...ordered.values()]
  if (!sameReferenceJson(current.sessionReferences ?? [], next))
    tr.setDocAttribute('sessionReferences', next.length ? next : null)
}

function mergeById<T extends BuddyMessageQuote | BuddyResourceQuote | BuddySessionReference>(existing: readonly T[] = [], incoming: readonly T[] = []) {
  const result = new Map(existing.map(item => [item.id, item]))
  for (const item of incoming) {
    const previous = result.get(item.id)
    if (previous && !sameReferenceJson(previous, item))
      throw new Error('Conflicting input material')
    result.set(item.id, item)
  }
  return result
}
