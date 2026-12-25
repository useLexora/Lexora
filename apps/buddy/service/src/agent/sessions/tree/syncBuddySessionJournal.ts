import type { SessionManager } from '@earendil-works/pi-coding-agent'
import { BuddyAgentRunError } from '../../../runs/runError'
import { ensureNativeManager } from '../../native/manager'
import { toBuddySessionStorageError } from '../BuddySessionErrors'

export function syncBuddySessionJournal(manager: SessionManager): void {
  const path = manager.getSessionFile()
  if (!path)
    throw new BuddyAgentRunError('SESSION_STORAGE_UNAVAILABLE')
  try {
    ensureNativeManager(manager).sync()
  }
  catch (error) {
    throw toBuddySessionStorageError(error) ?? error
  }
}
