import type { SessionTreeRepository } from '../../../storage/sessionTreeRepository'
import type { ExecutionThreadBinding } from '../../../storage/threadBindingRepository'
import { BuddyAgentRunError } from '../../../runs/runError'
import { isSessionTreeLocator, SessionTreeStorageError } from '../../../storage/sessionTreeRepository'
import { NativeSessionManager } from '../../native/manager'
import { BuddySessionStorageError } from '../BuddySessionErrors'

interface StoredSession {
  repository: SessionTreeRepository
  conversationId: string
  threadId?: string
  cwd?: string
}

// Preserve the public distinction between a mismatched identity and a failed
// commit. In particular a stale writer must invalidate its live session.
function access<T>(operation: () => T): T {
  try {
    return operation()
  }
  catch (cause) {
    if (cause instanceof SessionTreeStorageError && cause.code === 'CONVERSATION_BINDING_MISMATCH')
      throw new BuddyAgentRunError(cause.code)
    throw new BuddySessionStorageError({ cause })
  }
}

function load(source: StoredSession, locator: string) {
  if (!isSessionTreeLocator(locator))
    throw new BuddyAgentRunError('CONVERSATION_BINDING_MISMATCH')
  return access(() => source.repository.readBytes(source.conversationId, source.threadId, locator))
}

// Preview, history reconstruction and interrupted-run recovery have a mutable
// branch cursor but no commit callback, so edits stay local to the snapshot.
export function readStoredSession(source: StoredSession, locator: string) {
  const records = load(source, locator)
  return records === null ? null : access(() => NativeSessionManager.stored(source.cwd, records))
}

export function openStoredSession(
  source: StoredSession & { threadId: string, cwd: string },
  binding: ExecutionThreadBinding | null,
  rootType: string,
  beforeBinding: () => void,
) {
  const { repository, conversationId, threadId, cwd } = source
  let rootId: string
  let locator: string
  let records: string | Uint8Array
  if (binding) {
    rootId = binding.rootEntryId
    locator = binding.sessionFile
    const stored = load(source, locator)
    if (stored === null)
      throw new BuddySessionStorageError()
    records = stored
  }
  else {
    const seed = NativeSessionManager.inMemory(cwd)
    rootId = seed.appendCustomEntry(rootType, { conversationId, threadId })
    const initial = [seed.getHeader()!, ...seed.getEntries()]
    beforeBinding()
    locator = access(() => repository.create(conversationId, threadId, rootId, initial))
    records = JSON.stringify(initial)
  }
  const manager = access(() => NativeSessionManager.stored(cwd, records, {
    conversationId,
    threadId,
    locator,
    persist: (entries, expectedCount, write) => access(() => repository.append(locator, entries, expectedCount, rootId, write)),
  }))
  return { manager, rootId }
}
