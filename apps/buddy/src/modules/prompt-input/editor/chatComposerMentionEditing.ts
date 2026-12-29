import type { BuddyInlineNodeV1, BuddySessionReference } from '@buddy-shared/conversation/buddyUserContent'
import type { Editor } from '@tiptap/core'
import type { ChatPromptContextOption } from '../model/chatComposerInput'
import { buddyActorReferenceSchema, buddyResourceIdSchema, buddySessionReferencesSchema } from '@buddy-shared/conversation/buddyUserContent'
import { inlineNodeToEditorNode } from '../model/chatComposerDocument'
import { dispatchComposerEdit } from './chatComposerResourceEditing'

export function replaceChatComposerRangeWithMentions(
  editor: Editor,
  range: { from: number, to: number },
  options: readonly ChatPromptContextOption[],
  resourceIds: readonly string[],
): 'inserted' | 'session-limit' | 'unavailable' {
  const { attrs } = editor.state.doc
  const existing: readonly BuddySessionReference[] = attrs.sessionReferences ?? []
  const sessions = new Map(existing.map(reference => [reference.id, reference]))
  const resources = new Set<string>()
  const content: BuddyInlineNodeV1[] = []
  let index = 0
  for (const option of options) {
    if (option.kind === 'file') {
      const resourceId = buddyResourceIdSchema.parse(resourceIds[index++])
      if (!resources.has(resourceId))
        content.push({ type: 'resource_ref', resourceId })
      resources.add(resourceId)
    }
    else if (option.actorReference) {
      content.push(buddyActorReferenceSchema.parse(option.actorReference))
    }
    else if (option.sessionReference) {
      const reference = option.sessionReference
      sessions.set(reference.id, reference)
      content.push({ type: 'session_ref', sessionId: reference.id })
    }
    else if (option.quoteReference) {
      const reference = option.quoteReference
      const quotes = reference.quoteKind === 'message' ? attrs.quotes : attrs.resourceQuotes
      if (!quotes?.some((quote: { id: string }) => quote.id === reference.quoteId))
        return 'unavailable'
      content.push(reference)
    }
    else {
      return 'unavailable'
    }
  }
  const references = buddySessionReferencesSchema.safeParse([...sessions.values()])
  if (!references.success)
    return 'session-limit'
  const nodes = content.map(node => editor.schema.nodeFromJSON(inlineNodeToEditorNode(node, references.data)))
  nodes.push(editor.schema.text(' '))
  return dispatchComposerEdit(editor, editor.state.tr.replaceWith(range.from, range.to, nodes)) ? 'inserted' : 'unavailable'
}
