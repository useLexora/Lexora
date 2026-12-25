import type { DatabaseSync, StatementSync } from 'node:sqlite'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { isUint8Array } from 'node:util/types'
import { loadBinding } from '../agent/native/binding'
import { assertCommittedRead, withTransaction } from './transaction'

const SESSION_PREFIX = 'sqlite:session:'
const utf8 = new TextDecoder('utf-8', { fatal: true })

export function isSessionTreeLocator(value: string): boolean {
  return value.startsWith(SESSION_PREFIX)
}

export class SessionTreeStorageError extends Error {
  readonly code: 'CONVERSATION_BINDING_MISMATCH' | 'SESSION_STORAGE_UNAVAILABLE'

  constructor(code: SessionTreeStorageError['code'], message: string) {
    super(message)
    this.name = 'SessionTreeStorageError'
    this.code = code
  }
}

// A fresh cursor is always the first record in the checkpoint batch. An
// unchanged cursor already has an entry on the selected branch.
export interface SessionCursorWrite {
  branchId: string
  sequence: number
  existingId?: string
}

interface Seed {
  locator: string
  conversationId: string
  threadId?: string
  rootId?: string
  header: string
  entries?: string
  migratedFrom?: string
}

type StoreOperation = 'read' | 'create' | 'single' | 'batch' | 'checkpoint'

export interface SessionTreeBinding {
  prepareSessionStore: (prepare: DatabaseSync['prepare'], utf8: boolean, operation?: StoreOperation) => object
  readSessionTree: (statements: object, conversation: string, thread: string | undefined, locator: string) => Uint8Array | string | null
  insertSessionTree: (statements: object, seed: Seed) => void
  appendSessionTree: (statements: object, locator: string, entries: string, count: number, root: string | undefined, single: boolean, cursor?: SessionCursorWrite) => void
}

// Compile each operation before taking the write lock. Creation, batch
// appends and checkpoints share SQL on the same guarded connection.
function prepareStore(database: DatabaseSync) {
  const api = loadBinding()
  const prepared = new Map<string, StatementSync>()
  const operations: Partial<Record<StoreOperation, { api: SessionTreeBinding, statements: object }>> = {}
  function prepare(sql: string) {
    let statement = prepared.get(sql)
    if (!statement) {
      statement = database.prepare(sql)
      prepared.set(sql, statement)
    }
    return statement
  }
  return (operation: StoreOperation) => {
    return operations[operation] ??= {
      api,
      statements: api.prepareSessionStore(
        prepare,
        operation === 'read' && database.prepare('PRAGMA main.encoding').get()?.encoding === 'UTF-8',
        operation,
      ),
    }
  }
}

function access<T>(read: () => T): T {
  try {
    return read()
  }
  catch (error) {
    if (error instanceof Error) {
      const owner = 'LEXORA_SESSION_OWNER:'
      const storage = 'LEXORA_SESSION_STORAGE:'
      if (error.message.startsWith(owner))
        throw new SessionTreeStorageError('CONVERSATION_BINDING_MISMATCH', error.message.slice(owner.length))
      if (error.message.startsWith(storage))
        throw new SessionTreeStorageError('SESSION_STORAGE_UNAVAILABLE', error.message.slice(storage.length))
    }
    throw error
  }
}

export function createSessionTreeRepository(database: DatabaseSync) {
  let store: ReturnType<typeof prepareStore> | undefined
  function sessionStore(operation: StoreOperation) {
    store ??= prepareStore(database)
    return store(operation)
  }

  function readBytes(conversationId: string, threadId: string | undefined, locator: string): Uint8Array | null {
    assertCommittedRead(database)
    const { api, statements } = sessionStore('read')
    const records = access(() => api.readSessionTree(statements, conversationId, threadId, locator))
    if (records === null || isUint8Array(records))
      return records
    return Buffer.from(records, 'utf8')
  }

  return {
    create(conversationId: string, threadId: string, rootId: string, records: readonly unknown[]): string {
      assertCommittedRead(database)
      const { api, statements } = sessionStore('create')
      const locator = SESSION_PREFIX + randomUUID()
      const seed = {
        locator,
        conversationId,
        threadId,
        rootId,
        header: JSON.stringify(records[0]),
        entries: records.length > 1 ? JSON.stringify(records.slice(1)) : undefined,
      }
      withTransaction(database, () => access(() => api.insertSessionTree(statements, seed)))
      return locator
    },
    readBytes,
    read(conversationId: string, threadId: string | undefined, locator: string): string | null {
      const bytes = readBytes(conversationId, threadId, locator)
      return bytes === null ? null : utf8.decode(bytes)
    },
    append(locator: string, entries: string, expectedCount: number, rootId?: string, write?: SessionCursorWrite | 'single' | 'record'): void {
      assertCommittedRead(database)
      if (!Number.isSafeInteger(expectedCount) || expectedCount < 0 || expectedCount > 0xFFFF_FFFF)
        throw new SessionTreeStorageError('SESSION_STORAGE_UNAVAILABLE', 'Invalid session entry count')
      const single = typeof write === 'string'
      const cursor = typeof write === 'object' ? write : undefined
      const { api, statements } = sessionStore(single ? 'single' : cursor ? 'checkpoint' : 'batch')
      // The journal sends a bare object for a single write. Direct repository
      // callers may also supply the historical one-element array.
      const record = write === 'single' ? entries.slice(1, -1) : entries
      withTransaction(database, () => access(() => api.appendSessionTree(statements, locator, record, expectedCount, rootId, single, cursor)))
    },
  }
}

export type SessionTreeRepository = ReturnType<typeof createSessionTreeRepository>

interface MigratedTree {
  id: string
  sourcePath: string
}

// The database upgrade already owns the DDL transaction and publishes the
// binding only after verifying the imported root and all references.
export function insertSessionTree(database: DatabaseSync, conversationId: string, threadId: string | null, header: string, entries: string, migration?: MigratedTree): string {
  const { api, statements } = prepareStore(database)('create')
  const locator = SESSION_PREFIX + (migration?.id ?? randomUUID())
  access(() => api.insertSessionTree(statements, {
    locator,
    conversationId,
    threadId: threadId ?? undefined,
    header,
    entries: entries === '[]' ? undefined : entries,
    migratedFrom: migration?.sourcePath,
  }))
  return locator
}
