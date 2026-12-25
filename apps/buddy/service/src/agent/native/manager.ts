import type { Message, Usage } from '@earendil-works/pi-ai'
import type {
  FileEntry,
  NewSessionOptions,
  SessionEntry,
  SessionHeader,
  SessionManager,
  SessionProjection,
  SessionTreeNode,
} from '@earendil-works/pi-coding-agent'
import type { SessionCursorWrite } from '../../storage/sessionTreeRepository'
import type { PersistEntries } from './binding'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { isProxy } from 'node:util/types'
import { freezeEventSnapshot } from '../../../../shared/events/eventSnapshot'
import { NativeJournal } from './binding'
import { onlyContextReaders } from './contextHandlers'

interface StoredJournal {
  locator: string
  conversationId: string
  threadId: string
  persist: PersistEntries
}

interface JournalOptions {
  mode: 'memory' | 'create' | 'snapshot' | 'open' | 'exclusive'
  cwd?: string
  path?: string
  header?: SessionHeader
  entries?: readonly FileEntry[]
}

interface Selection {
  base: number | null
  leaf: number | null
}

type Projection = Selection & Pick<SessionProjection, 'model' | 'thinkingLevel'> & {
  entries: (number | { index: number, messages: SessionProjection['messages'] })[]
}

type BatchKind
  = | 'message'
    | 'custom'
    | 'custom_message'
    | 'model_change'
    | 'thinking_level_change'
    | 'usage'
    | 'compaction'
    | 'context_edit'

export type NativeEntryDraft = {
  [K in BatchKind]: K extends 'message'
    ? { type: K, message: Parameters<SessionManager['appendMessage']>[0] }
    : Omit<Extract<SessionEntry, { type: K }>, 'id' | 'parentId' | 'timestamp'>
}[BatchKind]

export type NativeManager = SessionManager & Pick<
  NativeSessionManager,
  'appendBatch' | 'appendDurableCustomEntry' | 'importEntries' | 'sync'
>

export class InvalidSessionJournalError extends Error {}

function journalError(cause: unknown, path: string | undefined, syscall: string) {
  const prefix = 'LEXORA_JOURNAL:'
  if (!(cause instanceof Error) || !cause.message.startsWith(prefix))
    return cause
  const { kind, code, message } = JSON.parse(cause.message.slice(prefix.length))
  if (kind === 'invalid' || kind === 'missing')
    return new InvalidSessionJournalError(message, { cause })
  return Object.assign(new Error(message, { cause }), {
    code: code ?? (kind === 'conflict' ? 'EBUSY' : 'EIO'),
    path,
    syscall,
  })
}

// Entries decoded from the journal may be shared across extension callbacks.
// Never share a mutable object with a caller or freeze the caller's input.
function immutable<T>(value: T): T {
  freezeEventSnapshot(value)
  return value
}

// A plain projection needs no history filtering. The request still validates
// and materializes every input reference against the current permissions.
function indexTextMessage(indices: number[], message: SessionProjection['messages'][number], position: number) {
  switch (message.role) {
    case 'system':
      return true
    case 'assistant':
      return message.stopReason !== 'error'
    case 'user':
      if (Array.isArray(message.content) && message.content.some(part => part?.type !== 'text'))
        return false
      if ('buddyInput' in message)
        indices.push(position)
      return true
    default:
      return false
  }
}

function headerFor(cwd: string, options?: NewSessionOptions): SessionHeader {
  const id = options?.id ?? randomUUID()
  if (!/^[A-Z0-9](?:[\w.-]*[A-Z0-9])?$/i.test(id))
    throw new Error('Invalid session id')
  return {
    type: 'session',
    version: 3,
    id,
    timestamp: new Date().toISOString(),
    cwd: resolve(cwd),
    parentSession: options?.parentSession,
  }
}

function defaultDirectory(cwd: string) {
  const root = process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent')
  return resolve(root, 'sessions', `--${resolve(cwd).replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`)
}

function createOptions(cwd: string, directory: string, options?: NewSessionOptions): JournalOptions {
  const header = headerFor(cwd, options)
  const name = `${header.timestamp.replace(/[:.]/g, '-')}_${header.id}.jsonl`
  return { mode: 'create', cwd, path: join(directory, name), header }
}

/**
 * The native journal owns persistence, entry validation, indices, branch
 * selection and projection. JS keeps only immutable decoded results so that
 * extensions see stable object identities when revisiting the same entry.
 */
export class NativeSessionManager implements Omit<SessionManager, '_persist' | 'createBranchedSession'> {
  readonly #journal: NativeJournal
  #header: SessionHeader
  #path?: string
  readonly #cwd: string
  readonly #directory?: string
  readonly #owner?: Readonly<Pick<StoredJournal, 'conversationId' | 'threadId'>>
  // An index has a stable identity for this journal's lifetime. Only rows
  // touched by the SDK are decoded and frozen on the host.
  #entries: (SessionEntry | undefined)[] = []
  #loaded = 0
  #branch?: { leaf: number | null, entries: SessionEntry[], current: boolean }
  #projection?: SessionProjection & { leaf: number | null, current: boolean, textInputs?: number[] }

  private constructor(
    options: JournalOptions,
    directory?: string,
    records?: string | Uint8Array,
    storage?: StoredJournal,
  ) {
    if (records === undefined) {
      this.#journal = this.#open(options)
    }
    else {
      const config = { mode: 'stored', cwd: resolve(options.cwd ?? process.cwd()) }
      try {
        this.#journal = new NativeJournal(
          JSON.stringify(config),
          storage?.persist,
          typeof records === 'string' ? Buffer.from(records) : records,
        )
      }
      catch (error) {
        throw journalError(error, storage?.locator, 'open')
      }
      if (storage) {
        this.#path = storage.locator
        this.#owner = Object.freeze({ conversationId: storage.conversationId, threadId: storage.threadId })
      }
    }
    this.#entries.length = this.getEntryCount()
    this.#header = immutable(this.#call<SessionHeader>('header'))
    this.#cwd = resolve(options.cwd ?? this.#header.cwd)
    this.#directory = directory ? resolve(directory) : undefined
  }

  // The SDK's nominal class contains private fields. Keep the conversion at
  // this one boundary and check the public interface at compile time.
  #asSdk(): NativeManager {
    return this as unknown as NativeManager
  }

  #open(options: JournalOptions, current?: NativeJournal) {
    const path = options.path && resolve(options.path)
    try {
      const encoded = JSON.stringify({ ...options, path, cwd: resolve(options.cwd ?? process.cwd()) })
      current?.replace(encoded)
      const journal = current ?? new NativeJournal(encoded)
      this.#path = options.mode === 'snapshot' ? undefined : path
      return journal
    }
    catch (error) {
      throw journalError(error, path, 'open')
    }
  }

  #call<T>(op: string, input?: unknown, cursor?: SessionCursorWrite): T {
    try {
      return JSON.parse(this.#journal.call(op, JSON.stringify(input), cursor))
    }
    catch (error) {
      throw journalError(error, this.#path, op === 'sync' ? 'fsync' : 'write')
    }
  }

  #invalidateSelection() {
    if (this.#branch)
      this.#branch.current = false
    if (this.#projection)
      this.#projection.current = false
  }

  static create(cwd: string, directory?: string, options?: NewSessionOptions) {
    return new NativeSessionManager(
      createOptions(cwd, directory ?? defaultDirectory(cwd), options),
      directory,
    ).#asSdk()
  }

  static open(path: string, directory?: string, cwd?: string) {
    return new NativeSessionManager({ mode: 'open', path, cwd }, directory).#asSdk()
  }

  static snapshot(path: string, cwd?: string) {
    return new NativeSessionManager({ mode: 'snapshot', path, cwd }).#asSdk()
  }

  static inMemory(cwd = process.cwd(), options?: NewSessionOptions, entries?: readonly FileEntry[]) {
    const header = options && entries?.[0]?.type !== 'session' ? headerFor(cwd, options) : undefined
    return new NativeSessionManager({ mode: 'memory', cwd, entries, header }).#asSdk()
  }

  static stored(cwd: string | undefined, records: string | Uint8Array, storage?: StoredJournal) {
    return new NativeSessionManager({ mode: 'memory', cwd }, undefined, records, storage).#asSdk()
  }

  static owner(manager: SessionManager) {
    return manager instanceof NativeSessionManager ? manager.#owner : undefined
  }

  static createExclusive(path: string, directory: string, cwd: string, entries: readonly FileEntry[]) {
    return new NativeSessionManager({ mode: 'exclusive', cwd, path, entries }, directory).#asSdk()
  }

  static from(manager: SessionManager): NativeManager {
    if (manager instanceof NativeSessionManager)
      return manager.#asSdk()
    const path = manager.getSessionFile()
    const cwd = manager.getCwd()
    const header = manager.getHeader()
    if (!header)
      throw new InvalidSessionJournalError('Missing session header')
    const directory = manager.getCustomSessionDir()
    const native = path && existsSync(path)
      ? NativeSessionManager.open(path, directory, cwd)
      : new NativeSessionManager(
          {
            mode: path ? 'create' : 'memory',
            cwd,
            path,
            entries: [header, ...manager.getEntries()],
          },
          directory,
        ).#asSdk()
    if (native.getSessionId() !== header.id || native.getEntryCount() !== manager.getEntryCount())
      throw new InvalidSessionJournalError('Session changed during transfer')
    const leaf = manager.getLeafId()
    if (leaf !== native.getLeafId()) {
      if (leaf === null)
        native.resetLeaf()
      else
        native.branch(leaf)
    }
    return native
  }

  static journal(manager: SessionManager) {
    if (manager instanceof NativeSessionManager)
      return manager.#journal
  }

  static project(manager: SessionManager) {
    if (manager instanceof NativeSessionManager) {
      return {
        branch: manager.getBranch(),
        messages: manager.buildSessionContext().messages,
        unknownUsage: manager.#call<boolean>('unknownUsage'),
      }
    }
  }

  #replace(options: JournalOptions) {
    if (this.#owner)
      throw new InvalidSessionJournalError('Cannot replace a bound SQLite session')
    this.#open(options, this.#journal)
    this.#branch = undefined
    this.#projection = undefined
    this.#entries = Array.from({ length: this.getEntryCount() })
    this.#loaded = 0
    this.#header = immutable(this.#call<SessionHeader>('header'))
  }

  setSessionFile(path: string) {
    this.#replace({ mode: 'open', cwd: this.#cwd, path })
  }

  newSession(options?: NewSessionOptions) {
    this.#replace(this.#path
      ? createOptions(this.#cwd, this.getSessionDir(), options)
      : { mode: 'memory', cwd: this.#cwd, header: headerFor(this.#cwd, options) })
    return this.#path
  }

  getHeader() {
    return this.#header
  }

  getSessionId() {
    return this.#header.id
  }

  getCwd() {
    return this.#cwd
  }

  getSessionFile() {
    return this.#path
  }

  isPersisted() {
    return this.#path !== undefined
  }

  getSessionDir() {
    return this.#path && !this.#owner ? this.#directory ?? defaultDirectory(this.#cwd) : ''
  }

  getCustomSessionDir() {
    return this.#directory
  }

  usesDefaultSessionDir() {
    return !this.#owner && !this.#directory
  }

  getSessionName() {
    return this.#call<string | null>('name') ?? undefined
  }

  getLeafId() {
    return this.#call<string | null>('leaf')
  }

  getLabel(id: string) {
    return this.#call<string | null>('label', id) ?? undefined
  }

  getEntryCount() {
    return this.#call<number>('count')
  }

  static hasMessages(manager: SessionManager) {
    return manager instanceof NativeSessionManager
      ? manager.#call<boolean>('hasMessages')
      : manager.getEntries().some(entry => entry.type === 'message')
  }

  static customEntries(manager: SessionManager, kind: string) {
    if (!(manager instanceof NativeSessionManager))
      return manager.getEntries().filter(entry => entry.type === 'custom' && entry.customType === kind)
    return manager.#select(manager.#call<number[]>('customIndices', kind))
  }

  #load(indices: number[]) {
    if (!indices.length)
      return
    const rows = this.#call<SessionEntry[]>('rows', indices)
    for (const [i, index] of indices.entries()) {
      this.#entries[index] = immutable(rows[i]!)
      this.#loaded++
    }
  }

  #select(indices: number[]) {
    if (this.#loaded < this.#entries.length)
      this.#load(indices.filter(index => this.#entries[index] === undefined))
    return indices.map(index => this.#entries[index]!)
  }

  #values(): SessionEntry[] {
    if (this.#loaded < this.#entries.length) {
      const missing: number[] = []
      for (let i = 0; i < this.#entries.length; i++) {
        if (this.#entries[i] === undefined)
          missing.push(i)
      }
      this.#load(missing)
    }
    return this.#entries as SessionEntry[]
  }

  getEntries() {
    return this.#values().slice()
  }

  getEntry(id: string) {
    const index = this.#call<number | null>('index', id)
    if (index === null)
      return undefined
    if (this.#entries[index] === undefined)
      this.#load([index])
    return this.#entries[index]
  }

  getLeafEntry() {
    const id = this.getLeafId()
    return id === null ? undefined : this.getEntry(id)
  }

  getChildren(parentId: string) {
    return this.#values().filter(entry => entry.parentId === parentId)
  }

  getBranch(fromId?: string): SessionEntry[] {
    const cached = fromId === undefined ? this.#branch : undefined
    if (cached?.current)
      return cached.entries.slice()
    const path = this.#call<Selection & { indices: number[] }>(
      'ancestors',
      { from: fromId, previous: cached?.leaf },
    )
    const entries = this.#select(path.indices)
    if (fromId !== undefined)
      return entries
    if (cached && path.base !== null && path.base === cached.leaf) {
      for (const entry of entries)
        cached.entries.push(entry)
      cached.current = true
      cached.leaf = path.leaf
      return cached.entries.slice()
    }
    this.#branch = { entries, current: true, leaf: path.leaf }
    return entries.slice()
  }

  getTree() {
    const nodes = new Map<string, SessionTreeNode>()
    const roots: SessionTreeNode[] = []
    for (const entry of this.#values()) {
      const node: SessionTreeNode = { entry, children: [] }
      nodes.set(entry.id, node)
      const parent = entry.parentId && nodes.get(entry.parentId)
      if (parent)
        parent.children.push(node)
      else
        roots.push(node)
      if (entry.type === 'label') {
        const target = nodes.get(entry.targetId)
        if (target) {
          target.label = entry.label || undefined
          target.labelTimestamp = entry.label ? entry.timestamp : undefined
        }
      }
    }
    for (const node of nodes.values())
      node.children.sort((a, b) => Date.parse(a.entry.timestamp) - Date.parse(b.entry.timestamp))
    return roots
  }

  // Rust decides whether the old selection is still a valid prefix.
  // A branch switch, edit or compaction can instead replace it atomically.
  #project() {
    const cached = this.#projection
    if (cached?.current)
      return cached
    const delta = this.#call<Projection>('projection', { previous: cached?.leaf })
    const reuse = cached && delta.base !== null && cached.leaf === delta.base
    const entries: SessionProjection['entries'] = reuse ? cached.entries : []
    const messages: SessionProjection['messages'] = reuse ? cached.messages : []
    let textInputs = reuse ? cached.textInputs : []
    if (this.#loaded < this.#entries.length) {
      const missing: number[] = []
      for (const item of delta.entries) {
        const index = typeof item === 'number' ? item : item.index
        if (this.#entries[index] === undefined)
          missing.push(index)
      }
      this.#load(missing)
    }
    for (const item of delta.entries) {
      const sourceEntry = this.#entries[typeof item === 'number' ? item : item.index]!
      const contribution = typeof item === 'number'
        ? sourceEntry.type === 'message' ? [sourceEntry.message] : []
        : immutable(item.messages)
      for (const message of contribution) {
        if (textInputs && !indexTextMessage(textInputs, message, messages.length))
          textInputs = undefined
        messages.push(message)
      }
      entries.push({ sourceEntry, messages: contribution })
    }
    return this.#projection = {
      leaf: delta.leaf,
      entries,
      messages,
      textInputs,
      model: immutable(delta.model),
      thinkingLevel: delta.thinkingLevel,
      current: true,
    }
  }

  buildSessionProjection(): SessionProjection {
    const { entries, messages, thinkingLevel, model } = this.#project()
    return {
      entries: entries.map(entry => ({ sourceEntry: entry.sourceEntry, messages: entry.messages.slice() })),
      messages: messages.slice(),
      model,
      thinkingLevel,
    }
  }

  #matchesProjection(messages: readonly object[]) {
    const cached = this.#projection
    return !!cached?.current && Array.isArray(messages) && !isProxy(messages)
      && Object.getPrototypeOf(messages) === Array.prototype
      && messages[Symbol.iterator] === Array.prototype[Symbol.iterator]
      && cached.messages.length === messages.length
      && cached.messages.every((message, index) => message === messages[index])
  }

  static matchesProjection(manager: SessionManager | undefined, messages: readonly object[]) {
    return manager instanceof NativeSessionManager && manager.#matchesProjection(messages)
  }

  static textHistory(manager: SessionManager | undefined, messages: readonly object[]) {
    if (!(manager instanceof NativeSessionManager))
      return
    const cached = manager.#projection
    if (!cached?.textInputs || !manager.#matchesProjection(messages))
      return
    // indexTextMessage admitted only provider roles. Never expose the arrays
    // that will receive the next journal delta to the materializer or hooks.
    return {
      history: cached.messages.slice() as Message[],
      inputIndices: cached.textInputs.slice(),
    }
  }

  // Only the exact frozen projection may be shared with read-only handlers.
  canShareContext(messages: readonly object[], handlers: Parameters<typeof onlyContextReaders>[0]) {
    return onlyContextReaders(handlers) && this.#matchesProjection(messages)
  }

  buildContextEntries() {
    return this.#project().entries.map(entry => entry.sourceEntry)
  }

  buildSessionContext() {
    const { messages, thinkingLevel, model } = this.#project()
    return { messages: messages.slice(), thinkingLevel, model }
  }

  branch(id: string) {
    this.#call('branch', id)
    this.#invalidateSelection()
  }

  resetLeaf() {
    this.#call('branch', null)
    this.#invalidateSelection()
  }

  sync() {
    this.#call('sync')
  }

  importEntries(entries: readonly FileEntry[]) {
    this.#call('import', entries)
    this.#entries.length = this.getEntryCount()
    this.#invalidateSelection()
  }

  #publish(entry: SessionEntry) {
    this.#entries.push(immutable(entry))
    this.#loaded++
  }

  #append(draft: object, op: 'append' | 'durable' | 'summary' = 'append') {
    const entry = this.#call<SessionEntry>(op, draft)
    this.#invalidateSelection()
    this.#publish(entry)
    return entry
  }

  appendBatch(drafts: readonly NativeEntryDraft[], cursor?: SessionCursorWrite): readonly SessionEntry[] {
    if (!drafts.length)
      return []
    // File-backed compatibility sessions retain their original append protocol.
    if (this.#path && !this.#owner)
      return drafts.map(draft => this.#append(draft))
    // Rust generates the parent chain and only returns after SQLite commits.
    // Do not invalidate cached selections or expose a prefix on failure.
    const entries = this.#call<SessionEntry[]>('appendBatch', drafts, cursor)
    this.#invalidateSelection()
    for (const entry of entries)
      this.#publish(entry)
    return entries
  }

  appendMessage(message: Parameters<SessionManager['appendMessage']>[0]) {
    return this.#append({ type: 'message', message }).id
  }

  appendThinkingLevelChange(thinkingLevel: string) {
    return this.#append({ type: 'thinking_level_change', thinkingLevel }).id
  }

  appendModelChange(provider: string, modelId: string) {
    return this.#append({ type: 'model_change', provider, modelId }).id
  }

  appendUsage(kind: string, provider: string, model: string, usage: Usage, note?: string) {
    const entry = this.#append({ type: 'usage', kind, provider, model, usage, note: note || undefined })
    if (entry.type !== 'usage')
      throw new InvalidSessionJournalError('Expected usage entry')
    return entry
  }

  appendCompaction(
    summary: string,
    firstKeptEntryId: string | null,
    tokensBefore: number,
    details?: unknown,
    fromHook?: boolean,
    usage?: Usage,
  ) {
    return this.#append({
      type: 'compaction',
      summary,
      firstKeptEntryId,
      tokensBefore,
      details,
      fromHook,
      usage,
    }).id
  }

  branchWithSummary(
    parentId: string | null,
    summary: string,
    details?: unknown,
    fromHook?: boolean,
    usage?: Usage,
  ) {
    return this.#append({ parentId, draft: { summary, details, fromHook, usage } }, 'summary').id
  }

  appendCustomEntry(customType: string, data?: unknown) {
    return this.#append({ type: 'custom', customType, data }).id
  }

  appendDurableCustomEntry(customType: string, data?: unknown) {
    return this.#append({ type: 'custom', customType, data }, 'durable').id
  }

  appendSessionInfo(name: string) {
    return this.#append({ type: 'session_info', name }).id
  }

  appendCustomMessageEntry(
    customType: string,
    content: Parameters<SessionManager['appendCustomMessageEntry']>[1],
    display: boolean,
    details?: unknown,
  ) {
    return this.#append({ type: 'custom_message', customType, content, display, details }).id
  }

  appendContextEdit(targetId: string, replacement: Parameters<SessionManager['appendContextEdit']>[1]) {
    return this.#append({ type: 'context_edit', targetId, replacement }).id
  }

  appendLabelChange(targetId: string, label: string | undefined) {
    return this.#append({ type: 'label', targetId, label }).id
  }
}

export const getNativeJournal = NativeSessionManager.journal
export const ensureNativeManager = NativeSessionManager.from
export const projectNativeSession = NativeSessionManager.project

export function appendContextBatch(
  manager: SessionManager,
  drafts: readonly Extract<NativeEntryDraft, { type: 'message' | 'custom_message' }>[],
) {
  if (manager instanceof NativeSessionManager) {
    manager.appendBatch(drafts)
    return
  }
  for (const draft of drafts) {
    if (draft.type === 'message')
      manager.appendMessage(draft.message)
    else
      manager.appendCustomMessageEntry(draft.customType, draft.content, draft.display, draft.details)
  }
}
