import type { SelectionReferenceRequest } from './workbenchSelectionReferences'
import { onScopeDispose, shallowRef } from 'vue'

export type ReferenceTargetOption = SelectionReferenceRequest['targets'][number]
export type ReferenceTargetChoice = { kind: 'view', id: string } | { kind: 'new-task' | 'clipboard' }

interface ReferencePrompt {
  viewId: string
  title: string
  targets: readonly ReferenceTargetOption[]
  allowClipboard: boolean
  finish: (choice: ReferenceTargetChoice | null) => void
}

export function useReferenceTargetPicker() {
  const picker = shallowRef<ReferencePrompt>()
  onScopeDispose(() => picker.value?.finish(null))
  function chooseTarget(request: Omit<SelectionReferenceRequest, 'quote'>, title: string, signal: AbortSignal, allowClipboard: boolean): Promise<ReferenceTargetChoice | null> {
    if (picker.value || signal.aborted)
      return Promise.resolve(null)
    return new Promise((resolve) => {
      const cancel = () => finish(null)
      function finish(choice: ReferenceTargetChoice | null) {
        if (picker.value?.finish !== finish)
          return
        signal.removeEventListener('abort', cancel)
        picker.value = undefined
        resolve(choice)
      }
      signal.addEventListener('abort', cancel, { once: true })
      picker.value = { viewId: request.viewId, title, targets: request.targets, allowClipboard, finish }
    })
  }
  return { picker, chooseTarget }
}
