import type { FileEntry, SessionEntry, SessionManager } from '@earendil-works/pi-coding-agent'
import type { RunRecord } from '../../../storage/runRecord'
import type { ThreadBindingRepository } from '../../../storage/threadBindingRepository'
import type { NativeEntryDraft, NativeManager } from '../../native/manager'
import type { BuddyTreeFact } from './BuddyTreeEvents'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, realpath } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { containsCanonicalPath } from '../../../../../platform/filesystem/filePaths'
import { BuddyAgentRunError } from '../../../runs/runError'
import { InvalidSessionJournalError, NativeSessionManager } from '../../native/manager'
import { BuddySessionStorageError, toBuddySessionStorageError } from '../BuddySessionErrors'
import { PUBLIC_CURSOR_TYPE, publicCursor } from './BuddyPublicCursor'
import { BuddyTreeEvents } from './BuddyTreeEvents'
import { openStoredSession, readStoredSession } from './storedSession'

const CHECKPOINT_TYPE = 'lexora.conversation.checkpoint.v1'
const ROOT_TYPE = 'lexora.conversation.root.v1'

export interface TreeCheckpoint {
  runId: string
  branchId: string
  position: 'before' | 'after'
  legacy?: boolean
}

type CheckpointRecovery = Extract<BuddyTreeFact, { kind: 'checkpoint.committed' }>['recovery']
type RecoveredMessage = Parameters<SessionManager['appendMessage']>[0]

export interface BuddyTreeStoreOptions {
  conversationsDirectory: string
  threads: Pick<ThreadBindingRepository, 'find' | 'findBinding' | 'bind' | 'sessionTrees'>
  onObserverError?: (error: unknown) => void
}

export class BuddyTreeStore {
  readonly #options: BuddyTreeStoreOptions
  readonly #events: BuddyTreeEvents
  readonly onDidCommit: BuddyTreeEvents['onDidCommit']
  readonly onDidFail: BuddyTreeEvents['onDidFail']

  constructor(options: BuddyTreeStoreOptions) {
    this.#options = options
    this.#events = new BuddyTreeEvents(options.onObserverError)
    this.onDidCommit = this.#events.onDidCommit
    this.onDidFail = this.#events.onDidFail
  }

  async open(conversationId: string, cwd: string, threadId: string) {
    this.#events.assertOpen()
    const operationId = randomUUID()
    let stage: 'open' | 'binding' = 'open'
    try {
      return await this.#open(conversationId, cwd, operationId, () => {
        stage = 'binding'
      }, threadId)
    }
    catch (error) {
      this.#events.fail(conversationId, stage, error, operationId)
      throw toBuddySessionStorageError(error) ?? error
    }
  }

  async #open(conversationId: string, cwd: string, operationId: string, beforeBinding: () => void, threadId: string) {
    const owner = this.#bindingOwner(conversationId, threadId)
    const binding = owner.findBinding()
    const repository = this.#options.threads.sessionTrees
    const readLegacy = (sessionFile: string | null) => this.readLegacy(conversationId, cwd, sessionFile, threadId)
    if (repository) {
      const { manager, rootId } = openStoredSession({ repository, conversationId, threadId, cwd }, binding, ROOT_TYPE, beforeBinding)
      assertRoot(manager, rootId, conversationId, threadId)
      if (!binding)
        this.#events.commit({ kind: 'binding.committed', conversationId, operationId, treeId: rootId, reason: 'created' })
      return new BuddyTreeJournal(manager, rootId, readLegacy, conversationId, this.#events, threadId)
    }
    const directory = await this.#directory(conversationId, threadId)
    let manager: NativeManager | undefined
    let rootId: string | undefined
    if (binding) {
      if (!containsCanonicalPath(directory, resolve(binding.sessionFile)))
        throw new BuddyAgentRunError('CONVERSATION_BINDING_MISMATCH')
      try {
        const path = await realpath(binding.sessionFile)
        if (!containsCanonicalPath(directory, path))
          throw new BuddyAgentRunError('CONVERSATION_BINDING_MISMATCH')
        manager = NativeSessionManager.open(path, directory, cwd)
        const root = manager.getEntry(binding.rootEntryId)
        if (root?.type !== 'custom' || root.customType !== ROOT_TYPE)
          throw new InvalidSessionJournalError()
        if (!matchesRoot(root.data, conversationId, threadId))
          throw new BuddyAgentRunError('CONVERSATION_BINDING_MISMATCH')
        rootId = binding.rootEntryId
      }
      catch (error) {
        if (!(error instanceof InvalidSessionJournalError) && !isMissingFile(error))
          throw error
        manager = undefined
      }
    }
    if (!manager || !rootId) {
      const path = join(directory, binding ? `tree-${randomUUID()}.jsonl` : 'tree.jsonl')
      const seed = NativeSessionManager.inMemory(cwd)
      rootId = seed.appendCustomEntry(ROOT_TYPE, { conversationId, threadId })
      let created = false
      try {
        manager = NativeSessionManager.createExclusive(path, directory, cwd, [seed.getHeader()!, ...seed.getEntries()])
        created = true
        this.#events.commit({ kind: 'file.created', conversationId, operationId, treeId: rootId })
      }
      catch (error) {
        if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'EEXIST')
          throw error
        const existing = await realpath(path)
        if (!containsCanonicalPath(directory, existing))
          throw new BuddyAgentRunError('CONVERSATION_BINDING_MISMATCH')
        manager = NativeSessionManager.open(existing, directory, cwd)
        const root = NativeSessionManager.customEntries(manager, ROOT_TYPE)[0]
        if (!root || root.type !== 'custom' || !matchesRoot(root.data, conversationId, threadId))
          throw new BuddyAgentRunError('SESSION_STORAGE_UNAVAILABLE')
        rootId = root.id
      }
      beforeBinding()
      owner.bind(path, rootId)
      this.#events.commit({ kind: 'binding.committed', conversationId, operationId, treeId: rootId, reason: binding ? 'replaced' : created ? 'created' : 'reconciled' })
    }
    return new BuddyTreeJournal(manager, rootId, readLegacy, conversationId, this.#events, threadId)
  }

  async read(conversationId: string, cwd: string, threadId: string) {
    this.#events.assertOpen()
    const binding = this.#bindingOwner(conversationId, threadId).findBinding()
    if (!binding)
      return null
    const repository = this.#options.threads.sessionTrees
    const snapshot = repository
      ? readStoredSession({ repository, conversationId, threadId, cwd }, binding.sessionFile)
      : await this.#fileSnapshot(conversationId, threadId, cwd, binding.sessionFile)
    if (!snapshot) {
      if (repository)
        throw new BuddySessionStorageError()
      return null
    }
    assertRoot(snapshot, binding.rootEntryId, conversationId, threadId)
    return { manager: snapshot, rootId: binding.rootEntryId, validateAncestry: (id: string) => validateAncestry(snapshot, id, binding.rootEntryId) }
  }

  async #fileSnapshot(conversationId: string, threadId: string, cwd: string, sessionFile: string) {
    const directory = await this.#directory(conversationId, threadId)
    try {
      const path = await realpath(sessionFile)
      if (!containsCanonicalPath(directory, path))
        throw new BuddyAgentRunError('CONVERSATION_BINDING_MISMATCH')
      return NativeSessionManager.snapshot(path, cwd)
    }
    catch (error) {
      if (isMissingFile(error) || error instanceof InvalidSessionJournalError)
        return null
      throw error
    }
  }

  async readLegacy(conversationId: string, cwd: string, sessionFile: string | null, threadId: string) {
    this.#events.assertOpen()
    if (!sessionFile)
      return null
    const repository = this.#options.threads.sessionTrees
    if (repository) {
      const manager = readStoredSession({ repository, conversationId, threadId, cwd }, sessionFile)
      if (manager?.getEntries().some(entry => entry.type === 'custom' && entry.customType === ROOT_TYPE
        && !matchesRoot(entry.data, conversationId, threadId) && !matchesRoot(entry.data, conversationId))) {
        throw new BuddyAgentRunError('CONVERSATION_BINDING_MISMATCH')
      }
      return manager && { path: sessionFile, manager }
    }
    const directory = await this.#directory(conversationId)
    if (threadId && containsCanonicalPath(join(directory, 'threads'), resolve(sessionFile))
      && !containsCanonicalPath(join(directory, 'threads', createHash('sha256').update(threadId).digest('hex')), resolve(sessionFile))) {
      throw new BuddyAgentRunError('CONVERSATION_BINDING_MISMATCH')
    }
    return readLegacySession(directory, sessionFile, cwd, threadId)
  }

  async #directory(conversationId: string, threadId?: string) {
    if (!/^[A-Z0-9][\w-]{0,127}$/i.test(conversationId))
      throw new BuddyAgentRunError('CONVERSATION_BINDING_MISMATCH')
    const base = join(this.#options.conversationsDirectory, conversationId, 'session')
    const directory = threadId ? join(base, 'threads', createHash('sha256').update(threadId).digest('hex')) : base
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const canonical = await realpath(directory)
    if (!containsCanonicalPath(await realpath(this.#options.conversationsDirectory), canonical))
      throw new BuddyAgentRunError('CONVERSATION_BINDING_MISMATCH')
    return canonical
  }

  #bindingOwner(conversationId: string, threadId: string) {
    const repository = this.#options.threads
    if (repository.find(threadId)?.conversationId !== conversationId)
      throw new BuddyAgentRunError('CONVERSATION_BINDING_MISMATCH')
    return {
      findBinding: () => repository.findBinding(threadId),
      bind: (path: string, rootId: string) => repository.bind(threadId, path, rootId),
    }
  }

  dispose() {
    this.#events.dispose()
  }
}

export class BuddyTreeJournal {
  readonly #checkpoints = new Map<string, string>()
  readonly #events: BuddyTreeEvents
  readonly #conversationId: string
  #failed = false

  readonly manager: NativeManager
  readonly rootId: string
  readonly readLegacy: (sessionFile: string | null) => ReturnType<BuddyTreeStore['readLegacy']>
  readonly threadId: string

  constructor(manager: NativeManager, rootId: string, readLegacy: BuddyTreeJournal['readLegacy'], conversationId: string, events: BuddyTreeEvents, threadId: string) {
    this.manager = manager
    this.threadId = threadId
    this.rootId = rootId
    this.readLegacy = readLegacy
    this.#conversationId = conversationId
    this.#events = events
    this.#index()
  }

  findCheckpoint(runId: string, position: TreeCheckpoint['position']) {
    const id = this.#checkpoints.get(`${runId}:${position}`)
    if (id)
      this.validateAncestry(id)
    return id
  }

  appendCheckpoint(run: Pick<RunRecord, 'id' | 'branchId'>, position: TreeCheckpoint['position'], parentId = this.manager.getLeafId()!, recovery?: CheckpointRecovery) {
    return this.#writeCheckpoint(run, position, parentId, recovery, [])
  }

  appendTurnStart(run: Pick<RunRecord, 'id' | 'branchId'>, throughSequence?: number) {
    return this.#writeCheckpoint(run, 'before', this.manager.getLeafId()!, undefined, [], throughSequence)
  }

  appendRecoveredMessages(run: RunRecord, position: TreeCheckpoint['position'], messages: readonly RecoveredMessage[], recovery: { missingAttachmentCount: number, recoveredImageCount: number }) {
    return this.#writeCheckpoint(run, position, this.rootId, { source: 'product_history', ...recovery }, messages)
  }

  #writeCheckpoint(run: Pick<RunRecord, 'id' | 'branchId'>, position: TreeCheckpoint['position'], parentId: string, recovery: CheckpointRecovery, messages: readonly RecoveredMessage[], throughSequence?: number) {
    this.#assertWritable()
    const existing = this.findCheckpoint(run.id, position)
    if (existing)
      return existing
    const operationId = randomUUID()
    const previousLeaf = this.manager.getLeafId()!
    try {
      if (previousLeaf !== parentId)
        this.manager.branch(parentId)
      const data: TreeCheckpoint = { runId: run.id, branchId: run.branchId, position, legacy: recovery?.source === 'legacy' || recovery?.source === 'product_history' }
      let id: string
      if (throughSequence !== undefined || (messages.length && NativeSessionManager.owner(this.manager))) {
        const drafts: NativeEntryDraft[] = messages.map(message => ({ type: 'message', message }))
        const cursor = throughSequence === undefined
          ? undefined
          : publicCursor(this.manager, { conversationId: this.#conversationId, threadId: this.threadId, branchId: run.branchId, throughSequence })
        if (cursor && typeof cursor !== 'string')
          drafts.push({ type: 'custom', customType: PUBLIC_CURSOR_TYPE, data: cursor })
        drafts.push({ type: 'custom', customType: CHECKPOINT_TYPE, data })
        const entries = this.manager.appendBatch(drafts, throughSequence === undefined
          ? undefined
          : {
              branchId: run.branchId,
              sequence: throughSequence,
              existingId: typeof cursor === 'string' ? cursor : undefined,
            })
        id = entries.at(-1)!.id
      }
      else {
        for (const message of messages)
          this.manager.appendMessage(message)
        id = this.manager.appendDurableCustomEntry(CHECKPOINT_TYPE, data)
      }
      this.#checkpoints.set(`${run.id}:${position}`, id)
      this.#events.commit({ kind: 'checkpoint.committed', operationId, conversationId: this.#conversationId, treeId: this.rootId, runId: run.id, branchId: run.branchId, checkpointId: id, position, ...(recovery ? { recovery } : {}) })
      return id
    }
    catch (error) {
      this.#failed = true
      this.#events.fail(this.#conversationId, 'checkpoint', error, operationId)
      throw toBuddySessionStorageError(error) ?? error
    }
    finally {
      this.manager.branch(previousLeaf)
    }
  }

  appendEntries(run: RunRecord, entries: readonly FileEntry[]) {
    this.#assertWritable()
    if (!entries.length)
      return
    const operationId = randomUUID()
    let stage: 'import' | 'import_index' = 'import'
    try {
      this.manager.importEntries(entries)
      this.#events.commit({ kind: 'entries.imported', operationId, conversationId: this.#conversationId, treeId: this.rootId, runId: run.id, branchId: run.branchId, entryCount: entries.length })
      stage = 'import_index'
      this.#index(entries)
    }
    catch (error) {
      this.#failed = true
      this.#events.fail(this.#conversationId, stage, error, operationId)
      throw toBuddySessionStorageError(error) ?? error
    }
  }

  validateAncestry(id: string) {
    validateAncestry(this.manager, id, this.rootId)
  }

  assertConversation(conversationId: string) {
    const root = this.manager.getEntry(this.rootId)
    if (root?.type !== 'custom' || !matchesRoot(root.data, conversationId, this.threadId))
      throw new BuddyAgentRunError('CONVERSATION_BINDING_MISMATCH')
  }

  assertRun(run: RunRecord) {
    this.assertConversation(run.conversationId)
    if (run.threadId !== this.threadId)
      throw new BuddyAgentRunError('CONVERSATION_BINDING_MISMATCH')
  }

  #index(entries: readonly FileEntry[] = NativeSessionManager.customEntries(this.manager, CHECKPOINT_TYPE)) {
    for (const entry of entries) {
      if (entry.type === 'session')
        continue
      const checkpoint = readCheckpoint(entry)
      if (checkpoint)
        this.#checkpoints.set(`${checkpoint.runId}:${checkpoint.position}`, entry.id)
    }
  }

  #assertWritable() {
    this.#events.assertOpen()
    if (this.#failed)
      throw new BuddyAgentRunError('SESSION_STORAGE_UNAVAILABLE')
  }
}

export function readCheckpoint(entry: SessionEntry): TreeCheckpoint | null {
  if (entry.type !== 'custom' || entry.customType !== CHECKPOINT_TYPE || !entry.data || typeof entry.data !== 'object')
    return null
  const data = entry.data as Partial<TreeCheckpoint>
  return typeof data.runId === 'string' && typeof data.branchId === 'string' && (data.position === 'before' || data.position === 'after') ? data as TreeCheckpoint : null
}

function validateAncestry(manager: SessionManager, id: string, rootId: string) {
  if (!manager.getBranch(id).some(entry => entry.id === rootId))
    throw new BuddyAgentRunError('SESSION_STORAGE_UNAVAILABLE')
}

function isMissingFile(error: unknown): boolean {
  return !!error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT'
}

async function readLegacySession(directory: string, sessionFile: string | null, cwd: string, threadId?: string) {
  if (!sessionFile || !isAbsolute(sessionFile))
    return null
  try {
    const path = await realpath(sessionFile)
    if (!containsCanonicalPath(directory, path))
      throw new BuddyAgentRunError('CONVERSATION_BINDING_MISMATCH')
    if (threadId && containsCanonicalPath(join(directory, 'threads'), path) && !containsCanonicalPath(join(directory, 'threads', createHash('sha256').update(threadId).digest('hex')), path))
      throw new BuddyAgentRunError('CONVERSATION_BINDING_MISMATCH')
    const manager = NativeSessionManager.snapshot(path, cwd)
    if (threadId && manager.getEntries().some(entry => entry.type === 'custom' && entry.customType === ROOT_TYPE
      && typeof entry.data === 'object' && entry.data && 'threadId' in entry.data && entry.data.threadId !== threadId)) {
      throw new BuddyAgentRunError('CONVERSATION_BINDING_MISMATCH')
    }
    return { path, manager }
  }
  catch (error) {
    if (isMissingFile(error) || error instanceof InvalidSessionJournalError)
      return null
    throw toBuddySessionStorageError(error) ?? error
  }
}

function assertRoot(manager: SessionManager, rootId: string, conversationId: string, threadId: string) {
  const root = manager.getEntry(rootId)
  if (root?.type !== 'custom' || root.customType !== ROOT_TYPE || !matchesRoot(root.data, conversationId, threadId))
    throw new BuddyAgentRunError('CONVERSATION_BINDING_MISMATCH')
}

function matchesRoot(data: unknown, conversationId: string, threadId?: string): boolean {
  if (!data || typeof data !== 'object')
    return false
  const root = data as { conversationId?: unknown, threadId?: unknown }
  return root.conversationId === conversationId && root.threadId === threadId
}
