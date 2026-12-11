import type { ContentWindow } from '@/platform/desktop/contentWindows'
import { shallowReactive } from 'vue'
import { contentWindows } from '@/platform/desktop/contentWindows'

interface CloseChoice {
  label: string
  type: 'error' | 'primary'
  accept?: () => boolean | void | Promise<boolean>
}

interface ClosePrompt {
  title: string
  content: string
  cancel: string
  choices: CloseChoice[]
}

export interface CloseConfirmation extends ClosePrompt {
  entry?: ContentWindow
  finish: (accepted: boolean) => void
}

export const closeConfirmations = shallowReactive(new Map<symbol, CloseConfirmation>())

export function confirmViewClose(prompt: ClosePrompt, windowId?: string, signal?: AbortSignal): Promise<boolean> {
  const entry = contentWindows.windows.value.find(entry => entry.id === windowId)
  if (signal?.aborted || (windowId && windowId !== 'main' && (!entry || entry.window.closed)))
    return Promise.resolve(false)
  return new Promise((resolve) => {
    const key = Symbol('close-confirmation')
    const cancel = () => finish(false)
    function finish(accepted: boolean) {
      if (!closeConfirmations.delete(key))
        return
      entry?.window.removeEventListener('pagehide', cancel)
      signal?.removeEventListener('abort', cancel)
      resolve(accepted)
    }
    closeConfirmations.set(key, { ...prompt, entry, finish })
    entry?.window.addEventListener('pagehide', cancel, { once: true })
    signal?.addEventListener('abort', cancel, { once: true })
  })
}
