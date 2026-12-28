import type { SessionEntry } from '@earendil-works/pi-coding-agent'
import type { BuddyToolOption } from '../../../../shared/buddies/buddyApi'
import type { ExecutionMailboxMessage } from '../../../../shared/executions/executionApi'
import type { BuddyPermissionSettings } from '../../../../shared/permissions/permissionMode'
import type { ToolExecutionTarget } from '../../approvals/toolClassification'
import type { BuddiesService } from '../../buddies/BuddiesService'
import type { BuddyDefinitionResolver } from '../../buddies/BuddyDefinitionResolver'
import type { ConversationMemberRepository } from '../../storage/conversationMemberRepository'
import type { AdmitChildExecutionInput, ExecutionRepository, ExecutionStateRecord } from '../../storage/executionRepository'
import type { MailboxRepository } from '../../storage/mailboxRepository'
import type { BuddyExtensionRunContext } from '../extensions/BuddyExtensionRunContext'
import type { ExecutionCoordinator } from './ExecutionCoordinator'
import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { currentPlatform } from '../../../../platform/currentPlatform'
import { MAX_BUDDY_MESSAGE_TEXT_LENGTH } from '../../../../shared/conversation/buddyMessageContent'
import { executionBriefSchema, executionContextModeSchema, executionReviewSchema, executionSubmissionSchema, renderExecutionBrief } from '../../../../shared/executions/executionWork'
import { readAvailableBuddy } from '../../buddies/readAvailableBuddy'
import { resolveShellExecution } from '../../sandbox/shellExecution'
import { ExecutionAdmissionError, executionFence, hashChildAdmissionRequest, MAX_CHILD_ATTEMPTS_PER_ROOT } from '../../storage/executionRepository'
import { canInheritRunTarget } from '../../storage/runExecutionContext'
import { getRoleToolDenial } from '../extensions/discovery/SessionToolScope'
import { isPiShellToolName, isShellToolName } from '../extensions/piBuiltinTools'
import { BuddySessionStorageError } from '../sessions/BuddySessionErrors'
import { readClosedForwardTargets } from './executionForwardEvidence'
import { readExecutionMailboxEntries } from './executionMailboxEntries'
import { executionResultPage } from './executionResultPage'

const delegationFields = z.object({
  attachmentIds: z.array(z.string().min(1).max(256)).max(32).optional(),
  brief: executionBriefSchema.optional(),
  submission: executionSubmissionSchema.optional(),
  review: executionReviewSchema.optional(),
  contextMode: executionContextModeSchema.optional(),
  contextSourceIds: z.array(z.string().min(1).max(256)).max(64).optional(),
  inputSourceId: z.string().optional(),
  targetId: z.string().min(1).max(256).optional(),
  runId: z.string().min(1).max(256).optional(),
  text: z.string().trim().min(1).max(MAX_BUDDY_MESSAGE_TEXT_LENGTH).optional(),
  questionId: z.string().min(1).max(128).optional(),
  audience: z.enum(['caller', 'user']).optional(),
  timeoutMs: z.number().int().min(1).max(60000).optional(),
  offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
}).strict()

export const delegationInputSchema = z.discriminatedUnion('operation', [
  z.object({
    operation: z.literal('forward'),
    runId: z.string().min(1).max(256),
    inputSourceId: z.string().min(1).max(256),
  }).strict(),
  delegationFields.extend({ operation: z.enum(['list', 'context', 'history', 'delegate', 'resume', 'submit', 'review', 'status', 'result', 'report', 'send', 'wait', 'answer', 'cancel']) }),
  delegationFields.extend({
    operation: z.literal('question'),
    audience: z.enum(['caller', 'user'], { error: 'Required for question: use "user" to ask the human, or "caller" to ask the delegating agent.' }),
  }),
])

export type DelegationInput = z.infer<typeof delegationInputSchema>

interface DelegationCaller {
  run: BuddyExtensionRunContext
  getPermissions: () => BuddyPermissionSettings
  getLinuxToolOptions?: () => readonly BuddyToolOption[]
}

function matchesDelegationTarget(caller: DelegationCaller, source: ExecutionStateRecord, previous: ExecutionStateRecord | null): boolean {
  const linux = Boolean(caller.getLinuxToolOptions)
  const context = source.run.executionContext
  if (linux && !context?.primaryDirectoryBinding)
    return false
  return !previous || canInheritRunTarget({ context, linux }, previous.run.executionContext)
}

export interface ExecutionDelegationServiceOptions {
  buddies: Pick<BuddiesService, 'get'>
  members: Pick<ConversationMemberRepository, 'list'>
  definitions: Pick<BuddyDefinitionResolver, 'capture'>
  executions: ExecutionRepository
  mailbox: MailboxRepository
  coordinator: Pick<ExecutionCoordinator, 'admitChild' | 'send' | 'forward' | 'wait' | 'answerQuestion' | 'cancel' | 'assertShellExecutionAllowed'>
  readToolOptions: (signal: AbortSignal) => Promise<readonly BuddyToolOption[]>
  stopExecution: (runId: string) => Promise<boolean>
  readResult: (runId: string) => Promise<string>
  actorTargets?: (rootRunId: string) => readonly string[]
}

export class ExecutionDelegationService {
  readonly #options: ExecutionDelegationServiceOptions

  constructor(options: ExecutionDelegationServiceOptions) {
    this.#options = options
  }

  assertShellExecutionAllowed(runId: string, target?: ToolExecutionTarget): void {
    this.#options.coordinator.assertShellExecutionAllowed(runId, target)
  }

  async execute(caller: DelegationCaller, requestKey: string, value: unknown, signal: AbortSignal, entries: readonly SessionEntry[] = []): Promise<unknown> {
    const input = delegationInputSchema.parse(value)
    signal.throwIfAborted()
    const source = this.#require(caller.run.runId)
    if (input.operation === 'forward')
      return this.#options.coordinator.forward(source.run.id, input.runId, input.inputSourceId)
    this.#options.executions.assertCurrent(executionFence(source, this.#require(source.run.rootRunId)))
    if (input.operation === 'submit') {
      if (!input.submission)
        throw new ExecutionAdmissionError('conflict')
      return this.#options.executions.submit(source.run.id, input.submission)
    }
    if (input.operation === 'review') {
      if (!input.runId || !input.review)
        throw new ExecutionAdmissionError('conflict')
      return this.#options.executions.review(source.run.id, input.runId, input.review)
    }
    if (input.operation === 'history') {
      const records = this.#options.executions.listOwnedWork(source.run.id, input.offset ?? 0, 12)
      return { nextOffset: records.length === 12 ? (input.offset ?? 0) + 12 : null, work: records.map(record => ({
        workId: record.work.workId,
        runId: record.run.id,
        actorId: record.run.buddyId,
        status: record.run.status,
        phase: record.phase,
        review: record.work.review ? { verdict: record.work.review.verdict, reason: record.work.review.reason.slice(0, 160) } : null,
        task: record.initialInput?.prompt.slice(0, 300) ?? '',
        resumable: record.phase === 'closed' && record.cleanupState === 'clean'
          && matchesDelegationTarget(caller, source, record),
      })) }
    }
    if (input.operation === 'context') {
      if (input.runId) {
        const { work, reply } = this.#options.executions.readPublicWork(source.run.id, input.runId)
        return executionResultPage({
          sources: [],
          attachmentIds: [],
          inputs: [],
          works: [{ ...work, actorName: this.#options.buddies.get(work.actorId).name }],
          replySourceId: reply?.sourceId ?? null,
          replyMessageId: reply?.messageId ?? null,
        }, reply?.text ?? null, input.offset ?? 0)
      }
      const materials = this.#options.executions.listContext(source.run.id).filter(material => material.kind !== 'message' || material.text.trim() || material.references?.length)
      const offset = input.offset ?? 0
      const attachments = this.#options.executions.listAttachments(source.run.id)
      const page = materials.slice(offset, offset + 12)
      const inputs = this.#options.executions.listAcceptedUserInputs(source.run.id, offset, 13)
      const works = this.#options.executions.listPublicWork(source.run.id, offset, 13)
      return {
        inputs: inputs.slice(0, 12).map(({ text: _text, ...input }) => input),
        works: works.slice(0, 12).map(work => ({ ...work, actorName: this.#options.buddies.get(work.actorId).name })),
        attachmentIds: attachments.slice(offset, offset + 12),
        sources: page.map(material => material.kind === 'message'
          ? { sourceId: material.sourceId, actorId: material.actorId, role: material.role, excerpt: material.text.slice(0, 240), referenceCount: material.references?.length ?? 0 }
          : { sourceId: material.sourceId, actorId: material.actorId, artifactCount: material.artifacts.length, names: material.artifacts.slice(0, 3).map(artifact => artifact.name.slice(0, 80)) }),
        nextOffset: inputs.length > 12 || works.length > 12 || offset + 12 < Math.max(materials.length, attachments.length) ? offset + 12 : null,
      }
    }
    if (input.operation === 'list')
      return this.#list(caller, source, signal)
    if (input.operation === 'delegate' || input.operation === 'resume')
      return this.#delegate(caller, source, requestKey, input, signal, entries)
    if (input.operation === 'report' || (input.operation === 'send' && input.runId === source.run.parentRunId)) {
      if (!source.run.parentRunId || !input.text || (input.operation === 'report' && (input.runId || input.targetId)))
        throw new ExecutionAdmissionError('unauthorized')
      const parent = this.#require(source.run.parentRunId)
      await this.#options.coordinator.send(source.run.id, { messageId: createHash('sha256').update(JSON.stringify([source.run.id, requestKey])).digest('hex'), kind: 'supplement', targetRunId: parent.run.id, targetGeneration: parent.run.generation, text: input.text, ...(input.operation === 'report' ? { purpose: 'progress' as const } : {}) })
      return { runId: parent.run.id, status: 'queued' }
    }
    if (input.operation === 'question') {
      if (!input.text)
        throw new ExecutionAdmissionError('conflict')
      const target = input.audience === 'user' ? source : source.run.parentRunId ? this.#require(source.run.parentRunId) : null
      if (!target)
        throw new ExecutionAdmissionError('unauthorized')
      const questionId = createHash('sha256').update(JSON.stringify([source.run.id, requestKey])).digest('hex')
      await this.#options.coordinator.send(source.run.id, { messageId: questionId, questionId, kind: 'question', audience: input.audience, targetRunId: target.run.id, targetGeneration: target.run.generation, text: input.text })
      return { questionId, status: 'waiting_for_answer', audience: input.audience }
    }
    if (input.operation === 'answer') {
      if (!input.questionId || !input.text)
        throw new ExecutionAdmissionError('conflict')
      await this.#options.coordinator.answerQuestion(source.run.id, input.questionId, input.text)
      return { questionId: input.questionId, status: 'accepted' }
    }
    const target = input.runId ? input.operation === 'result' ? this.#requireOwned(source, input.runId) : this.#requireRelated(source, input.runId) : source
    if (input.operation === 'result') {
      if (!input.runId)
        throw new ExecutionAdmissionError('unauthorized')
      const report = target.phase === 'closed' ? await this.#options.readResult(target.run.id) : null
      const offset = input.offset ?? 0
      const { contextSourceIds: _sources, ...work } = target.work
      return executionResultPage({ runId: target.run.id, work, phase: target.phase, status: target.run.status, errorCode: target.run.errorCode }, report, offset)
    }
    if (input.operation === 'send') {
      if (!input.text || !input.runId || target.run.id === source.run.id)
        throw new ExecutionAdmissionError('conflict')
      await this.#options.coordinator.send(source.run.id, { messageId: createHash('sha256').update(JSON.stringify([source.run.id, requestKey])).digest('hex'), kind: 'supplement', targetRunId: target.run.id, targetGeneration: target.run.generation, text: input.text })
      return { runId: target.run.id, status: 'accepted' }
    }
    if (input.operation === 'cancel') {
      if (target.run.parentRunId !== source.run.id)
        throw new ExecutionAdmissionError('unauthorized')
      await this.#options.coordinator.cancel(target.run.id, 'RUN_CANCELLED', this.#options.stopExecution)
    }
    if (input.operation === 'wait') {
      if (target.run.id !== source.run.id && target.run.parentRunId !== source.run.id)
        throw new ExecutionAdmissionError('unauthorized')
      const children = this.#options.executions.listChildren(source.run.rootRunId, source.run.id)
      const questionsForCaller = children.flatMap(record => this.#options.mailbox.listQuestions(record.run.id)
        .flatMap(message => message.kind === 'question' && (message.audience ?? 'caller') === 'caller'
          && message.targetRunId === source.run.id && this.#options.mailbox.findQuestion(message.questionId)?.open
          ? [{ runId: record.run.id, questionId: message.questionId, text: message.text }]
          : []))
      const { pending, delivered } = this.#readInbox(source, entries)
      if (questionsForCaller.length)
        return { ...this.#status(source, target, pending, children), waitStatus: 'needs_answer', questionsForCaller }
      const pendingResults = new Set(pending.filter(message => message.kind === 'result').map(message => message.sourceRunId))
      const targets = input.runId
        ? [target.run.id]
        : children
            .filter(item => item.phase !== 'closed' || pendingResults.has(item.run.id))
            .map(item => item.run.id)
      const awaitingAnswer = this.#options.mailbox.listQuestions(source.run.id)
        .some(message => message.kind === 'question' && this.#options.mailbox.findQuestion(message.questionId)?.open)
      if (!targets.length && !pending.length && !awaitingAnswer)
        return this.#status(source, target, pending, children)
      const waitStatus = await this.#options.coordinator.wait(source.run.id, targets, input.timeoutMs ?? 30000, signal, delivered)
      if (waitStatus === 'timedout')
        return { ...this.status(source.run.id, target.run.id, entries), waitStatus }
    }
    return this.status(source.run.id, target.run.id, entries)
  }

  pending(callerId: string, entries: readonly SessionEntry[]) {
    return this.#readInbox(this.#require(callerId), entries).pending
  }

  #readInbox(source: ExecutionStateRecord, entries: readonly SessionEntry[]) {
    const journal = readExecutionMailboxEntries(entries, { runId: source.run.id, generation: source.run.generation })
    const seen = new Map(journal.map(entry => [entry.message.messageId, entry.message]))
    const delivered: string[] = []
    const pending = this.#options.mailbox.listUnconsumed(source.run.id).filter((message) => {
      const previous = seen.get(message.messageId)
      if (!previous)
        return true
      if (JSON.stringify(previous) !== JSON.stringify(message))
        throw new BuddySessionStorageError()
      delivered.push(message.messageId)
      return false
    })
    return { pending, delivered }
  }

  status(callerId: string, targetId: string, entries: readonly SessionEntry[] = []) {
    const source = this.#require(callerId)
    const target = this.#requireRelated(source, targetId)
    return this.#status(source, target, this.#readInbox(source, entries).pending)
  }

  #status(source: ExecutionStateRecord, target: ExecutionStateRecord, updates: ExecutionMailboxMessage[], sourceChildren?: readonly ExecutionStateRecord[]) {
    const summarize = (record: ExecutionStateRecord) => ({
      runId: record.run.id,
      workId: record.work.workId,
      previousRunId: record.work.previousRunId,
      contextMode: record.work.contextMode,
      actorId: record.run.buddyId,
      kind: record.run.executionKind,
      parentRunId: record.run.parentRunId,
      phase: record.phase,
      status: record.run.status,
      errorCode: record.run.errorCode,
      cleanup: record.cleanupState,
      questions: (record.run.id === source.run.id || record.run.parentRunId === source.run.id ? this.#options.mailbox.listQuestions(record.run.id) : []).flatMap(question => question.kind === 'question' ? [{ questionId: question.questionId, text: question.text, audience: question.audience ?? 'caller', open: this.#options.mailbox.findQuestion(question.questionId)?.open ?? false }] : []),
    })
    const { childAttempts } = this.#options.executions.treeSummary(source.run.rootRunId)
    const children = sourceChildren && target.run.id === source.run.id
      ? sourceChildren
      : this.#options.executions.listChildren(target.run.rootRunId, target.run.id)
    const siblings = source.run.parentRunId === null
      ? []
      : source.run.parentRunId === target.run.id ? children : this.#options.executions.listChildren(source.run.rootRunId, source.run.parentRunId)
    return {
      ...summarize(target),
      budget: { childAttempts: MAX_CHILD_ATTEMPTS_PER_ROOT, remaining: Math.max(0, MAX_CHILD_ATTEMPTS_PER_ROOT - childAttempts) },
      children: children.map(summarize),
      peers: siblings.filter(record => record.run.id !== source.run.id).map(summarize),
      updates,
    }
  }

  #catalog(source: ExecutionStateRecord) {
    const snapshot = source.run.actorSnapshot
    if (!snapshot || snapshot.kind !== 'actor')
      return { actors: [], npcs: [] }
    const npcIds = this.#options.buddies.get(snapshot.id).settings.npcTeamEnabled ? snapshot.settings.npcIds : []
    const ids = [...npcIds, ...this.#options.members.list(source.run.conversationId).map(member => member.actorId)]
    const targets = this.#options.actorTargets?.(source.run.rootRunId) ?? []
    const available = [...new Set(ids)].flatMap((id) => {
      const buddy = readAvailableBuddy(id => this.#options.buddies.get(id), id)
      return buddy && buddy.id !== source.run.buddyId
        && (buddy.kind === 'npc' || targets.length < 2 || targets.includes(buddy.id))
        ? [{ id: buddy.id, name: buddy.name, description: buddy.description, kind: buddy.kind }]
        : []
    })
    return { actors: available.filter(item => item.kind === 'actor'), npcs: available.filter(item => item.kind === 'npc') }
  }

  async #list(caller: DelegationCaller, source: ExecutionStateRecord, signal: AbortSignal) {
    const catalog = this.#catalog(source)
    const identity = caller.run.actorIdentity ?? source.run.actorSnapshot ?? { id: source.run.buddyId, kind: source.run.executionKind === 'npc_child' ? 'npc' : 'actor', name: undefined, description: undefined }
    if (identity.id !== source.run.buddyId)
      throw new ExecutionAdmissionError('stale')
    const self = { id: identity.id, name: identity.name, description: identity.description, kind: identity.kind, executionKind: source.run.executionKind }
    if (!catalog.actors.length && !catalog.npcs.length)
      return { self, ...catalog }
    const toolOptions = caller.getLinuxToolOptions ? caller.getLinuxToolOptions() : await this.#options.readToolOptions(signal)
    const isDesktopShell = (name: string) => caller.getLinuxToolOptions ? name === 'lexora_desktop_shell' : isShellToolName(name)
    signal.throwIfAborted()
    const permissions = caller.getPermissions()
    const describe = (target: (typeof catalog.npcs)[number]) => {
      const buddy = this.#options.buddies.get(target.id)
      const selection = buddy.settings.tools
      const selected = selection.mode === 'all' ? null : new Set(selection.mode === 'selected' ? selection.ids : [])
      const readOnly = permissions.executionProfile === 'read_only' || source.fileAccessCeiling === 'read_only'
        || source.run.actorSnapshot?.settings.limits.fileAccess === 'read_only' || buddy.settings.limits.fileAccess === 'read_only'
      const executionProfile = permissions.executionProfile
      const roleTools = toolOptions.filter(tool => !getRoleToolDenial(tool.name, tool, selected, readOnly ? 'read_only' : 'inherit')
        && (currentPlatform.hostShellSupervision || !isDesktopShell(tool.name)))
      const unifiedShell = roleTools.some(tool => tool.name === 'lexora_shell')
      const tools = unifiedShell ? roleTools.filter(tool => !isPiShellToolName(tool.name)) : roleTools
      const desktopShell = caller.getLinuxToolOptions ? null : resolveShellExecution(readOnly ? 'read_only' : executionProfile)
      const shell = desktopShell
        ? { tool: unifiedShell ? 'lexora_shell' : desktopShell.dialect, boundary: desktopShell.boundary, readOnly: desktopShell.readOnly }
        : { tool: 'lexora_host_shell', boundary: 'host', readOnly: false, target: 'linux', dialect: 'bash' }
      return {
        ...target,
        revision: buddy.executionRevision ?? buddy.revision,
        tools: tools.map(tool => tool.name),
        unavailableToolIds: [...selected ?? []].filter(id => !toolOptions.some(tool => tool.id === id)),
        executionProfile,
        fileAccessLimit: readOnly ? 'read_only' : 'inherit',
        shell: tools.some(tool => tool.name === shell.tool) ? shell : null,
        ...tools.some(tool => tool.name === 'lexora_desktop_shell')
          ? { desktopShell: { tool: 'lexora_desktop_shell', boundary: 'host', readOnly: false, target: 'desktop', dialect: currentPlatform.shell } }
          : {},
      }
    }
    const currentCatalog = this.#catalog(source)
    return { self, actors: currentCatalog.actors.map(describe), npcs: currentCatalog.npcs.map(describe) }
  }

  async #delegate(caller: DelegationCaller, source: ExecutionStateRecord, requestKey: string, input: Exclude<DelegationInput, { operation: 'forward' }>, signal: AbortSignal, entries: readonly SessionEntry[]) {
    const previous = input.operation === 'resume' && input.runId ? this.#require(input.runId) : null
    if (!matchesDelegationTarget(caller, source, previous))
      throw new ExecutionAdmissionError('stale')
    const targetId = previous?.run.buddyId ?? input.targetId
    if (!targetId || (!input.text && !input.brief) || source.run.actorSnapshot?.kind !== 'actor' || !caller.run.requestModel
      || (input.operation === 'resume' && !previous)) {
      throw new ExecutionAdmissionError('unauthorized')
    }
    this.#options.executions.assertNoForwardFallback(source.run.id, targetId)
    const latestInput = this.#options.executions.findForwardGuardInput(source.run.id)
    if (latestInput) {
      for (const runId of readClosedForwardTargets(entries, source.run.id, latestInput)) {
        if (this.#options.executions.requirePublicWork(source.run.id, runId).run.buddyId === targetId)
          throw new ExecutionAdmissionError('forward_closed')
      }
    }
    const catalog = this.#catalog(source)
    const target = [...catalog.actors, ...catalog.npcs].find(item => item.id === targetId)
    if (!target)
      throw new ExecutionAdmissionError('unauthorized')
    const rootGeneration = this.#require(source.run.rootRunId).run.generation
    const { definition } = await this.#options.definitions.capture({
      buddyId: target.id,
      kind: target.kind,
      conversationId: source.run.conversationId,
      callerModel: caller.run.requestModel,
    })
    signal.throwIfAborted()
    const permissions = caller.getPermissions()
    const readOnly = previous?.fileAccessCeiling === 'read_only' || previous?.run.executionProfile === 'read_only' || source.fileAccessCeiling === 'read_only' || source.run.actorSnapshot.settings.limits.fileAccess === 'read_only' || definition.settings.limits.fileAccess === 'read_only'
    const id = randomUUID()
    const request: AdmitChildExecutionInput = {
      callerId: source.run.id,
      work: {
        ...(previous ? { previousRunId: previous.run.id } : {}),
        contextMode: input.contextMode ?? previous?.work.contextMode ?? 'isolated',
        contextSourceIds: input.contextSourceIds ?? [],
        ...(input.brief ? { brief: input.brief } : {}),
      },
      expectedCallerGeneration: source.run.generation,
      expectedRootGeneration: rootGeneration,
      authorization: { ...permissions, ...(readOnly ? { fileAccessCeiling: 'read_only' as const } : {}) },
      requestKey,
      requestHash: '',
      resultMailboxId: randomUUID(),
      run: {
        id,
        buddyId: definition.id,
        actorSnapshot: definition,
        conversationId: source.run.conversationId,
        branchId: source.run.branchId,
        triggeringMessageId: randomUUID(),
        provider: definition.model.providerId,
        model: definition.model.modelId,
        purpose: source.run.purpose,
        approvalPolicy: permissions.approvalPolicy,
        executionProfile: previous?.run.executionProfile === 'read_only' ? 'read_only' : permissions.executionProfile,
        executionContext: source.run.executionContext,
        startedAt: new Date().toISOString(),
      },
      initialInput: { prompt: [input.text, input.brief ? renderExecutionBrief(input.brief) : null].filter(Boolean).join('\n\n'), attachmentIds: input.attachmentIds ?? [], contextItems: [], reasoning: definition.model.reasoning, serviceTier: definition.model.serviceTier },
    }
    request.requestHash = hashChildAdmissionRequest(request)
    const accepted = await this.#options.coordinator.admitChild(request)
    return { runId: accepted.run.id, workId: accepted.work.workId, previousRunId: accepted.work.previousRunId, contextMode: accepted.work.contextMode, actorId: accepted.run.buddyId, kind: accepted.run.executionKind, status: accepted.run.status, phase: accepted.phase }
  }

  #require(id: string): ExecutionStateRecord {
    const record = this.#options.executions.find(id)
    if (!record)
      throw new ExecutionAdmissionError('stale')
    return record
  }

  #requireOwned(source: ExecutionStateRecord, id: string): ExecutionStateRecord {
    const target = this.#require(id)
    const parent = target.run.parentRunId ? this.#require(target.run.parentRunId) : null
    if (!parent || parent.run.buddyId !== source.run.buddyId || target.run.conversationId !== source.run.conversationId
      || target.run.branchId !== source.run.branchId || source.run.actorSnapshot?.kind !== 'actor') {
      throw new ExecutionAdmissionError('unauthorized')
    }
    return target
  }

  #requireRelated(source: ExecutionStateRecord, id: string): ExecutionStateRecord {
    const target = id === source.run.id ? source : this.#require(id)
    if (target.run.rootRunId !== source.run.rootRunId || (target.run.id !== source.run.id && target.run.parentRunId !== source.run.id
      && target.run.id !== source.run.parentRunId && !(source.run.parentRunId && target.run.parentRunId === source.run.parentRunId))) {
      throw new ExecutionAdmissionError('unauthorized')
    }
    return target
  }
}
