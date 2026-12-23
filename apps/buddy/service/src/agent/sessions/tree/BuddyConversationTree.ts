import type { Api, Model } from '@earendil-works/pi-ai'
import type { AgentSession } from '@earendil-works/pi-coding-agent'
import type { ConversationHistoryRepository } from '../../../storage/conversationHistoryRepository'
import type { ConversationTreeRepository } from '../../../storage/conversationTreeRepository'
import type { RunRecord } from '../../../storage/runRecord'
import type { RunRepository } from '../../../storage/runRepository'
import type { ThreadBindingRepository } from '../../../storage/threadBindingRepository'
import type { BuddySessionRecoveryService } from '../recovery/BuddySessionRecoveryService'
import type { BuddyTreeJournal } from './BuddyTreeStore'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { publicConversationMaterialSchema } from '../../../conversations/publicConversationContext'
import { BuddyAgentRunError } from '../../../runs/runError'
import { readBuddyInputReference } from '../../context/BuddyInputReference'
import { appendPublicPreview, planPublicContext, PUBLIC_CONTEXT_TYPE, renderPublicMaterial, synchronizePublicContext } from './BuddyPublicContext'
import { BuddyTreeRecovery, findLegacyRunBoundary } from './BuddyTreeRecovery'
import { BuddyTreeStore, readCheckpoint } from './BuddyTreeStore'
import { INTERRUPTED_TOOL_CONTEXT, interruptedToolContext } from './interruptedToolContext'

export interface BuddyConversationTreeOptions {
  conversationsDirectory: string
  conversations: Pick<ConversationHistoryRepository, 'listBranchMessages'>
  repository: ConversationTreeRepository
  threads: Pick<ThreadBindingRepository, 'find' | 'findBinding' | 'bind'>
  runs: Pick<RunRepository, 'findById'>
  isRunHistoryAvailable?: (runId: string) => boolean
  recovery: Pick<BuddySessionRecoveryService, 'create'>
  onObserverError?: (error: unknown) => void
}

export class BuddyConversationTree {
  readonly #store: BuddyTreeStore
  readonly #options: BuddyConversationTreeOptions
  readonly #pending = new Set<Promise<unknown>>()
  readonly #openings = new Map<string, Promise<unknown>>()
  #stopping = false
  #closing: Promise<void> | undefined
  readonly onDidCommit: BuddyTreeStore['onDidCommit']
  readonly onDidFail: BuddyTreeStore['onDidFail']

  constructor(options: BuddyConversationTreeOptions) {
    this.#options = options
    this.#store = new BuddyTreeStore(options)
    this.onDidCommit = this.#store.onDidCommit
    this.onDidFail = this.#store.onDidFail
  }

  open(run: RunRecord, cwd: string, model: Model<Api>) {
    const captured = { ...run }
    const key = run.threadId
    const previous = this.#openings.get(key) ?? Promise.resolve()
    const result = this.#run(() => previous.catch(() => {}).then(() => this.#open(captured, cwd, model)))
    this.#openings.set(key, result)
    void result.finally(() => {
      if (this.#openings.get(key) === result)
        this.#openings.delete(key)
    }).catch(() => {})
    return result
  }

  async #open(run: RunRecord, cwd: string, model: Model<Api>) {
    const journal = await this.#store.open(run.conversationId, cwd, run.threadId)
    const cursor = new BuddyConversationTreeCursor(this.#options, journal, model)
    cursor.manager.branch(await cursor.resolveStart(run))
    return cursor
  }

  preview(conversationId: string, branchId: string, cwd: string, threadId: string) {
    return this.snapshot(conversationId, branchId, cwd, undefined, 'after', threadId)
  }

  snapshot(conversationId: string, branchId: string, cwd: string, sourceRunId: string | undefined, position: 'before' | 'after', threadId: string, publicMessageId?: string): Promise<SessionManager> {
    return this.#run(() => this.#snapshot(conversationId, branchId, cwd, sourceRunId, position, threadId, publicMessageId))
  }

  async #snapshot(conversationId: string, branchId: string, cwd: string, sourceRunId: string | undefined, position: 'before' | 'after', threadId: string, publicMessageId?: string): Promise<SessionManager> {
    const options = this.#options
    const source = sourceRunId ? options.runs.findById(sourceRunId) : null
    if (source && source.conversationId !== conversationId)
      throw new BuddyAgentRunError('CONVERSATION_BINDING_MISMATCH')
    const targetThread = threadId
    const identity = options.threads.find(targetThread)
    if (identity && (identity.conversationId !== conversationId || identity.kind !== 'actor'))
      throw new BuddyAgentRunError('CONVERSATION_BINDING_MISMATCH')
    const journal = identity ? await this.#store.read(conversationId, cwd, targetThread) : null
    let manager = journal?.manager ?? SessionManager.inMemory(cwd)
    const throughSequence = publicMessageId ? options.repository.getMessagePublicSequence(conversationId, publicMessageId) - (position === 'before' ? 1 : 0) : source ? options.repository.getRunPublicBoundary(source.id, position) : options.repository.getPublicSequence(conversationId)
    const history = readPublicHistory(options, conversationId, branchId, targetThread, throughSequence)
    const candidates = history.candidates(source, position)
    if (journal) {
      const checkpoints = Map.groupBy(manager.getEntries(), entry => readCheckpoint(entry)?.runId)
      let target = journal.rootId
      for (const { run, position } of candidates) {
        const checkpoint = checkpoints.get(run.id)?.find(entry => readCheckpoint(entry)?.position === position && history.isPublicCheckpoint(manager, entry.id))
        if (checkpoint) {
          target = checkpoint.id
          break
        }
      }
      journal.validateAncestry(target)
      manager.branch(target)
    }
    else {
      for (const candidate of candidates) {
        const legacy = await this.#store.readLegacy(conversationId, cwd, candidate.run.piSessionFile, targetThread)
        if (!legacy)
          continue
        const boundary = findLegacyRunBoundary(legacy.manager, candidate.run, candidate.position)
        if (!boundary)
          continue
        if (boundary.entryId) {
          legacy.manager.branch(boundary.entryId)
          if (!history.isPublicCheckpoint(legacy.manager, boundary.entryId))
            continue
        }
        else {
          legacy.manager.resetLeaf()
        }
        manager = legacy.manager
        break
      }
    }
    for (const feedback of checkpointFeedback(manager, { conversationId, branchId, threadId }, options))
      manager.appendCustomMessageEntry(feedback.customType, feedback.content, feedback.display, feedback.details)
    appendPublicPreview(manager, history.materials, { conversationId, branchId, threadId: targetThread, throughSequence })
    return manager
  }

  dispose(): Promise<void> {
    this.#stopping = true
    this.#closing ??= Promise.allSettled([...this.#pending]).then(() => this.#store.dispose())
    return this.#closing
  }

  #run<T>(operation: () => Promise<T>): Promise<T> {
    if (this.#stopping)
      return Promise.reject(new Error('Conversation tree is stopped'))
    const accepted = Promise.withResolvers<T>()
    this.#pending.add(accepted.promise)
    void accepted.promise.finally(() => this.#pending.delete(accepted.promise)).catch(() => {})
    void operation().then(accepted.resolve, accepted.reject)
    return accepted.promise
  }
}

export class BuddyConversationTreeCursor {
  readonly #resolving = new Set<string>()
  #activeRun: RunRecord | null = null
  readonly #recovery: BuddyTreeRecovery

  readonly #options: BuddyConversationTreeOptions
  readonly #journal: BuddyTreeJournal

  constructor(options: BuddyConversationTreeOptions, journal: BuddyTreeJournal, model: Model<Api>) {
    this.#options = options
    this.#journal = journal
    this.#recovery = new BuddyTreeRecovery(journal, model, options)
  }

  get manager() { return this.#journal.manager }
  get rootId() { return this.#journal.rootId }
  get recoveredFromProductHistory() { return this.#recovery.recoveredFromProductHistory }
  get recoveryDegradation() { return this.#recovery.recoveryDegradation }

  previewPendingPublicInput(conversationId: string, branchId: string, messages: AgentSession['messages']): AgentSession['messages'] {
    const { repository } = this.#options
    const throughSequence = repository.getPublicSequence(conversationId)
    const materials = repository.listPublications(conversationId, branchId, throughSequence)
    const pending = planPublicContext(this.manager, materials, { conversationId, branchId, threadId: this.#journal.threadId, throughSequence })
    if (!pending.length)
      return []
    const inputs = new Set(messages.flatMap(message => readBuddyInputReference(message)?.messageId ?? []))
    const answers = new Set(messages.flatMap(message => message.role === 'assistant' ? [message.content.filter(part => part.type === 'text').map(part => part.text).join('')] : []))
    return pending.filter(material => material.kind !== 'message' || !(inputs.has(material.messageId)
      || (material.runId === this.#activeRun?.id && material.role === 'assistant' && answers.has(material.text))))
      .map(details => ({ role: 'custom', customType: PUBLIC_CONTEXT_TYPE, content: renderPublicMaterial(details), display: false, details, timestamp: Date.now() }))
  }

  async begin(session: AgentSession, runId: string) {
    const run = this.#options.runs.findById(runId)
    if (!run)
      throw new BuddyAgentRunError('CONVERSATION_BINDING_MISMATCH')
    const target = await this.resolveStart(run)
    this.#journal.validateAncestry(target)
    const result = await session.navigateTree(target, { summarize: false })
    if (result.cancelled || result.aborted || this.manager.getLeafId() !== target)
      throw new BuddyAgentRunError('CONVERSATION_BINDING_MISMATCH')
    for (const feedback of checkpointFeedback(this.manager, run, this.#options))
      await session.sendCustomMessage<unknown>(feedback, { triggerTurn: false })
    {
      const work = this.#options.repository.findWork(run.id)
      await synchronizePublicContext(session, this.#options.repository, {
        conversationId: run.conversationId,
        threadId: run.threadId,
        branchId: run.branchId,
        throughSequence: this.#options.repository.getPublicSnapshot(run.id),
        ...(work?.contextMode === 'isolated' ? { sourceIds: work.contextSourceIds } : {}),
        ...(run.purpose !== 'conversation.compaction' ? { skipMessageId: run.triggeringMessageId } : {}),
      })
    }
    this.#activeRun = run
    this.manager.branch(this.#journal.appendCheckpoint(run, 'before'))
  }

  finish() {
    const run = this.#activeRun
    if (!run)
      return
    this.manager.branch(this.#journal.appendCheckpoint(run, 'after'))
    this.#activeRun = null
  }

  async resolveStart(run: RunRecord): Promise<string> {
    this.#journal.assertRun(run)
    const work = this.#options.repository.findWork(run.id)
    if (work?.contextMode === 'isolated' || run.executionKind === 'npc_child') {
      if (!work?.previousRunId)
        return this.rootId
      const previous = this.#options.runs.findById(work.previousRunId)
      if (!previous || previous.threadId !== run.threadId || previous.branchId !== run.branchId
        || this.#options.isRunHistoryAvailable?.(previous.id) === false) {
        throw new BuddyAgentRunError('SESSION_STORAGE_UNAVAILABLE')
      }
      return this.#checkpoint(previous.id, 'after')
    }
    const explicit = this.#options.repository.findSource(run.id)
    const throughSequence = this.#options.repository.getPublicSnapshot(run.id)
    const history = readPublicHistory(this.#options, run.conversationId, run.branchId, run.threadId, throughSequence)
    const source = explicit ? this.#options.runs.findById(explicit.sourceRunId) : null
    for (const candidate of history.candidates(source, explicit?.position ?? 'after', run.id)) {
      if (candidate.run.piSessionFile === this.manager.getSessionFile() && !this.#journal.findCheckpoint(candidate.run.id, 'before') && !this.#journal.findCheckpoint(candidate.run.id, 'after'))
        continue
      const checkpoint = await this.#checkpoint(candidate.run.id, candidate.position)
      if (history.isPublicCheckpoint(this.manager, checkpoint))
        return checkpoint
    }
    return this.rootId
  }

  async #checkpoint(runId: string, position: 'before' | 'after'): Promise<string> {
    const key = `${runId}:${position}`
    const run = this.#options.runs.findById(runId)
    if (!run || this.#resolving.has(key))
      throw new BuddyAgentRunError('CONVERSATION_BINDING_MISMATCH')
    this.#journal.assertRun(run)
    const existing = this.#journal.findCheckpoint(runId, position)
    if (existing) {
      return existing
    }
    this.#resolving.add(key)
    try {
      if (run.piSessionFile === this.manager.getSessionFile()) {
        if (position === 'before')
          return this.resolveStart(run)
        const before = this.#journal.findCheckpoint(run.id, 'before')
        if (before && run.status !== 'queued' && run.status !== 'running') {
          let endpoint = before
          const entries = this.manager.getEntries()
          for (const entry of entries.slice(entries.findIndex(entry => entry.id === before) + 1)) {
            if (readCheckpoint(entry))
              break
            if (entry.parentId === endpoint)
              endpoint = entry.id
          }
          return this.#journal.appendCheckpoint(run, position, endpoint, { source: 'native_endpoint' })
        }
        throw new BuddyAgentRunError('SESSION_STORAGE_UNAVAILABLE')
      }
      return await this.#recovery.restore(run, position)
    }
    finally {
      this.#resolving.delete(key)
    }
  }
}

function checkpointFeedback(manager: SessionManager, owner: Pick<RunRecord, 'conversationId' | 'branchId' | 'threadId'>, options: BuddyConversationTreeOptions) {
  const failure = checkpointFailureMessage(manager, options.repository, owner.conversationId, owner.threadId)
  const interrupted = interruptedToolContext(manager, owner, options.runs.findById, options.repository)
  return [failure, interrupted].filter(feedback => feedback !== undefined)
}

function checkpointFailureMessage(manager: SessionManager, repository: ConversationTreeRepository, conversationId: string, threadId: string) {
  const leaf = manager.getLeafEntry()
  const checkpoint = leaf && readCheckpoint(leaf)
  if (checkpoint?.position !== 'after')
    return
  const failure = repository.findModelFailure(checkpoint.runId, conversationId, checkpoint.branchId, threadId)
  if (!failure)
    return
  return {
    customType: 'lexora.model-failure.v1',
    content: `Host record for the preceding failed model request (not an assistant reply): ${failure.summary} [${failure.code}]`,
    display: false,
    details: { runId: checkpoint.runId, failure },
  }
}

function readPublicHistory(options: BuddyConversationTreeOptions, conversationId: string, branchId: string, threadId: string, throughSequence: number) {
  const { repository } = options
  const branches = new Set(repository.listPublicBranchIds(conversationId, branchId))
  const materials = repository.listPublications(conversationId, branchId, throughSequence)
  const sources = new Set(materials.map(material => material.sourceId))
  const inputIds = new Set(materials.flatMap(material => material.kind === 'message' && material.role === 'user' ? [material.messageId] : []))
  const runs = repository.listRuns(conversationId)
  const byId = new Map(runs.map(run => [run.id, run]))
  const head = repository.getPublicSequence(conversationId)
  const byBranch = new Map<string, Map<string | null, typeof materials>>()
  function publications(run: RunRecord) {
    let grouped = byBranch.get(run.branchId)
    if (!grouped) {
      const all = run.branchId === branchId && throughSequence === head ? materials : repository.listPublications(conversationId, run.branchId, head)
      grouped = Map.groupBy(all, material => material.runId)
      byBranch.set(run.branchId, grouped)
    }
    return grouped.get(run.id) ?? []
  }

  function* candidates(source: RunRecord | null | undefined, position: 'before' | 'after', excludeRunId?: string) {
    if (source?.threadId === threadId && options.isRunHistoryAvailable?.(source.id) !== false)
      yield { run: source, position }
    for (let i = runs.length - 1; i >= 0; i--) {
      const run = runs[i]!
      if (run.id === excludeRunId || run.threadId !== threadId || !branches.has(run.branchId) || run.status === 'queued' || run.status === 'running')
        continue
      if (options.isRunHistoryAvailable?.(run.id) === false || repository.getRunPublicBoundary(run.id, 'after') > throughSequence)
        continue
      const owned = publications(run)
      if (owned.every(material => sources.has(material.sourceId)) && (run.branchId === branchId || owned.length > 0 || run.purpose === 'conversation.compaction'))
        yield { run, position: 'after' as const }
    }
  }

  function isPublicCheckpoint(manager: SessionManager, entryId: string): boolean {
    const branch = manager.getBranch(entryId)
    const childInputs = new Set(branch.flatMap((entry) => {
      const checkpoint = readCheckpoint(entry)
      const run = checkpoint && byId.get(checkpoint.runId)
      return run?.executionKind === 'actor_child' ? [run.triggeringMessageId] : []
    }))
    for (const entry of branch) {
      const checkpoint = readCheckpoint(entry)
      if (checkpoint && options.isRunHistoryAvailable?.(checkpoint.runId) === false)
        return false
      const completed = checkpoint?.position === 'after' ? byId.get(checkpoint.runId) : null
      if (completed && publications(completed).some(material => !sources.has(material.sourceId)))
        return false
      if (entry.type === 'custom_message' && entry.customType === INTERRUPTED_TOOL_CONTEXT) {
        const owner = entry.details
        if (!owner || typeof owner !== 'object' || !('branchId' in owner) || owner.branchId !== branchId)
          return false
      }
      if (entry.type === 'custom_message' && entry.customType === PUBLIC_CONTEXT_TYPE) {
        const parsed = publicConversationMaterialSchema.safeParse(entry.details)
        if (!parsed.success || !sources.has(parsed.data.sourceId))
          return false
      }
      if (entry.type === 'message') {
        const input = readBuddyInputReference(entry.message)
        if (input && !inputIds.has(input.messageId) && !childInputs.has(input.messageId))
          return false
      }
    }
    return true
  }
  return { materials, candidates, isPublicCheckpoint }
}
