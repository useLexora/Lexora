import type { SessionManager } from '@earendil-works/pi-coding-agent'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { containsCanonicalPath } from '../../../../platform/filesystem/filePaths'
import { releaseSession, seedSession } from './client'
import { getNativeJournal, NativeSessionManager } from './manager'
import { Transcript } from './transcript'

// Only an explicitly supplied SDK manager can require a file snapshot.
// The service always passes the live native journal, including on resume.
function snapshot(manager: SessionManager, directory: string, path: string, leaf: string) {
  try {
    const file = realpathSync(path)
    if (!containsCanonicalPath(directory, file))
      return
    const session = NativeSessionManager.snapshot(file)
    if (session.getSessionId() !== manager.getSessionId())
      return
    session.branch(leaf)
    return session
  }
  catch {
    // This optional optimization must not repair, reopen for write or create a file.
    return undefined
  }
}

export function preloadJournal(manager: SessionManager, directory: string) {
  const leaf = manager.getLeafId()
  const file = manager.getSessionFile()
  if (!leaf || !file)
    return
  const session = getNativeJournal(manager) ? manager : snapshot(manager, directory, file, leaf)
  const journal = session && getNativeJournal(session)
  const values = session?.buildSessionContext().messages
  const prefix = values && JSON.stringify(values)
  const key = randomUUID()
  const count = journal && prefix ? seedSession(key, journal, Buffer.byteLength(prefix)) : 0
  let closed = false

  return {
    async claim<T extends object>(messages: readonly T[]) {
      // Yield to a concurrent close during session initialization.
      await Promise.resolve()
      if (closed || !count || !prefix || !values || count !== messages.length)
        return
      // Native projections are recursively frozen. Extension replacements
      // must match exactly, even when they have the same number of messages.
      if (!values.every((m, i) => Object.is(m, messages[i])) && JSON.stringify(messages) !== prefix)
        return
      const isolated: T[] = JSON.parse(prefix)
      closed = true
      return { messages: isolated, transcript: Transcript.restored(key, count, prefix, values) }
    },

    close() {
      if (!closed && count)
        releaseSession(key)
      closed = true
    },
  }
}
