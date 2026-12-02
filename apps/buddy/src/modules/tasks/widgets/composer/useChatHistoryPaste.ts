import type { Editor } from '@tiptap/core'
import type { ChatComposerEditorOptions } from './typing'
import { computed, onScopeDispose, shallowRef, watch } from 'vue'
import { readChatUserClipboard } from '../../model/transcript/chatUserClipboard'
import { captureHistoryPasteTarget } from './insertHistoryInput'

export function useChatHistoryPaste(options: ChatComposerEditorOptions, notify: (pastedText: boolean) => void) {
  const targets = new Set<ReturnType<typeof captureHistoryPasteTarget>>()
  const pending = shallowRef(0)
  let previous = Promise.resolve()
  function cancel() {
    for (const target of targets) target.dispose()
    targets.clear()
    pending.value = 0
    previous = Promise.resolve()
  }
  watch([options.draftId, options.editorKey, options.isSending], cancel, { flush: 'sync' })
  onScopeDispose(cancel)

  function handle(editor: Editor, event: ClipboardEvent) {
    const data = event.clipboardData
    if (!data || data.files?.length)
      return false
    const source = readChatUserClipboard(data)
    if (!source)
      return false
    event.preventDefault()
    const text = data.getData('text/plain')
    const target = captureHistoryPasteTarget(editor)
    targets.add(target)
    pending.value = targets.size
    const isCurrent = () => targets.has(target) && !editor.isDestroyed && editor.isEditable && !options.isSending.value
    const restore = async () => {
      try {
        if (!isCurrent())
          return
        const content = source === 'expired' ? null : await options.restoreHistoryInput?.(source, isCurrent)
        if (isCurrent() && (!content || !target.insert(content)))
          notify(target.insertText(text))
      }
      catch {
        if (isCurrent())
          notify(target.insertText(text))
      }
      finally {
        target.dispose()
        targets.delete(target)
        pending.value = targets.size
      }
    }
    previous = previous.then(restore, restore)
    return true
  }
  return { handle, pending: computed(() => pending.value > 0) }
}
