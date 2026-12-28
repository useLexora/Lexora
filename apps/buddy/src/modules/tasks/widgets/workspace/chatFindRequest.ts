type ChatFindListener = () => void

const listeners = new Set<ChatFindListener>()

/** Broadcast Mod+F from the workbench command to the active chat workspace. */
export function requestChatFind(): void {
  for (const listener of [...listeners])
    listener()
}

export function onChatFindRequest(listener: ChatFindListener): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
