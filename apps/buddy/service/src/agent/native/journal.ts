import type { SessionManager } from '../contracts/session'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { containsCanonicalPath } from '../../../../platform/filesystem/filePaths'
import { releaseSession, seedSession } from './client'
import { getNativeJournal, NativeSessionManager } from './manager'
import { Transcript } from './transcript'

// Only used for the frozen, depth-limited JSON decoded from a native journal.
// Give session_start a mutable copy without parsing the entire prefix again.
// Spread creates own data properties even for an extension key named "__proto__".
function copyJournalJson(value: unknown): unknown {
  if (value === null || typeof value !== 'object')
    return value === 0 ? 0 : value
  if (Array.isArray(value))
    return value.map(copyJournalJson)
  const copy: Record<string, unknown> = { ...value }
  for (const key of Object.keys(copy)) {
    const child = copy[key]
    if (child !== null && typeof child === 'object')
      copy[key] = copyJournalJson(child)
    else if (Object.is(child, -0))
      copy[key] = 0
  }
  return copy
}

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
  const native = values && NativeSessionManager.matchesProjection(session, values)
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
      const same = values.every((m, i) => Object.is(m, messages[i]))
      if (!same && JSON.stringify(messages) !== prefix)
        return
      const isolated: T[] = native && same ? values.map(copyJournalJson) as T[] : JSON.parse(prefix)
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
