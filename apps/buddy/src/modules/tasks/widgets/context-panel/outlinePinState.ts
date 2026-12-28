import { reactive } from 'vue'

export interface OutlinePanelState {
  expanded: boolean
  opacity: number
  position?: { left: number, top: number }
}

const pinnedDocuments = reactive(new Map<string, OutlinePanelState>())

export function pinnedOutline(key: string) {
  return pinnedDocuments.get(key)
}

export function setPinnedOutline(key: string, state: OutlinePanelState | null) {
  if (state)
    pinnedDocuments.set(key, state)
  else
    pinnedDocuments.delete(key)
}
