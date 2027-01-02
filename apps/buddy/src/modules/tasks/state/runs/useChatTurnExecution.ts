import type { LocalChatApi } from '@buddy-electron/shared/localChatApi'
import type { ParsedBuddyChatCommand } from '@buddy-shared/conversation/buddyChatCommands'
import type { BuddyUserContentV1 } from '@buddy-shared/conversation/buddyUserContent'
import type { BuddyInputDelivery, LocalPromptContextItem } from '@buddy-shared/conversation/chatApi'
import type { ExecutionTarget } from '@buddy-shared/executions/executionPresentationApi'
import type { BuddyApprovalPolicy } from '@buddy-shared/permissions/approvalPolicy'
import type { BuddyExecutionProfile } from '@buddy-shared/permissions/executionProfile'
import type { LocalRun } from '@buddy-shared/runs/runApi'

import type { ActorInputTarget } from '../composer/useActorInputTarget'
import type { ComposerTarget } from '../composer/useComposerTarget'
import type { ChatRunSync } from './typing'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import type { ChatComposerSubmitPayload } from '@/modules/prompt-input'
import type { ChatSession } from '@/modules/tasks/state/conversations/useChatSession'
import type { ChatDrafts, ChatDraftSnapshot, TaskModelSelection } from '@/modules/tasks/state/drafts/typing'
import type { TaskIndexData } from '@/modules/tasks/state/task-index/useTaskIndexData'
import type { RuntimeSupervisorStore } from '@/platform/runtime/useRuntimeSupervisorStore'
import { isBuddyRunChatCommand, parseBuddyChatCommand } from '@buddy-shared/conversation/buddyChatCommands'
import { getBuddyUserContentActorReferences, getBuddyUserContentResourceIds } from '@buddy-shared/conversation/buddyUserContent'
import { isExecutionTextInput } from '@buddy-shared/executions/executionComposerInput'
import { computed, onScopeDispose, readonly, shallowReactive, shallowRef, watch } from 'vue'
import { translateBuddy } from '@/i18n/buddyI18n'
import { createRequestIdRegistry } from '@/modules/tasks/model/requests/chatRequestIdentity'
import { readChatCommandFailure, resolveLocalChatErrorMessage } from '@/shared/lib/localChatError'
import { parseDraftScopeKey } from '../../model/drafts/draftScope'
import { useChatQueue } from './useChatQueue'

interface ValueRef<T> {
  readonly value: T
}

export interface UseChatTurnExecutionOptions {
  actorInput?: { [Key in 'target' | 'execution' | 'mailboxTarget' | 'delivery']: ValueRef<ActorInputTarget[Key]['value']> }
  getNewBuddyId?: () => string | undefined
  activeRun: ValueRef<LocalRun | null>
  approvalPolicy: ValueRef<BuddyApprovalPolicy>
  api: { chat: Pick<LocalChatApi['chat'], 'cancel' | 'executeCommand' | 'startTurn' | 'enqueue' | 'listQueue' | 'cancelQueued' | 'steerQueued'>, executions?: Pick<LocalChatApi['executions'], 'sendDraft'> }
  canSendDraft: ValueRef<boolean>
  archived?: ValueRef<boolean>
  taskIndexData: Pick<TaskIndexData, 'refreshIndex'>
  session: Pick<ChatSession, | 'acceptTurn'
  | 'activeBranchId'
  | 'activeConversationId'
  | 'branches'
  | 'generation'
  | 'isCurrent'
  | 'upsertBranch'>
  drafts: Pick<ChatDrafts, | 'acknowledgeSend'
  | 'confirmOpen'
  | 'draftId'
  | 'isPersisted'
  | 'resourceIdsForDraft'
  | 'setUserContent'
  | 'snapshot'>
  composerTarget: ComposerTarget
  draftScopeKey: ValueRef<string>
  draftChangedMessage: () => string
  executionProfile: ValueRef<BuddyExecutionProfile>
  flushModelSelection: () => Promise<boolean>
  getRunTerminationMessage: (errorCode: string | null) => string
  isUpdatingPermissionSettings: ValueRef<boolean>
  language: ValueRef<BuddyLocale>
  modelSelection: Pick<TaskModelSelection, 'selectedModel'>
  onActionCommandRunStarted: (runId: string) => void
  onDraftCommitted?: (draftId: string, conversationId: string) => void
  persistWorkspaceState: () => Promise<boolean>
  runSync: Pick<ChatRunSync, 'applyRunStart' | 'upsertRuns' | 'refreshActiveConversation'>
  runtimeSupervisor: Pick<RuntimeSupervisorStore, 'runtimeState'>
  setErrorMessage: (message: string | null) => void
  unavailableCommandMessage: () => string
}

export function useChatTurnExecution(options: UseChatTurnExecutionOptions) {
  const targetKind = computed(() => options.composerTarget.current.value.kind)
  const queueSession = {
    activeConversationId: options.session.activeConversationId,
    activeBranchId: computed(() => targetKind.value === 'conversation_branch' ? options.session.activeBranchId.value : null),
  }
  const queue = useChatQueue({ api: options.api.chat, session: queueSession, runtime: options.runtimeSupervisor, refreshConversation: options.runSync.refreshActiveConversation, onError: error => options.setErrorMessage(resolveLocalChatErrorMessage(error, options.language.value)), onUnavailable: reason => options.setErrorMessage(translateBuddy(options.language.value, reason === 'incompatible' ? 'desktop.chat.queueIncompatible' : reason === 'unavailable' ? 'desktop.chat.queueUnavailable' : 'desktop.chat.queueActionFailed')) })
  const isSending = shallowRef(false)
  const submissionRevision = shallowRef(0)
  const requestIds = createRequestIdRegistry()
  const pendingDeliveries = new Map<string, { delivery?: BuddyInputDelivery, mailboxTarget: ExecutionTarget | null, enqueue: boolean }>()
  const pendingCancellationWatches = new Set<() => void>()
  const pendingCancellations = shallowReactive(new Map<string, LocalRun>())
  const stoppingRunId = computed(() => {
    const run = [...pendingCancellations.values()].find(run =>
      run.conversationId === options.session.activeConversationId.value
      && run.branchId === options.session.activeBranchId.value)
    return run?.id ?? null
  })
  let isDisposed = false
  onScopeDispose(() => {
    isDisposed = true
    for (const stop of pendingCancellationWatches)
      stop()
    pendingCancellationWatches.clear()
    pendingCancellations.clear()
    pendingDeliveries.clear()
  }, true)
  const canSend = computed(() =>
    options.runtimeSupervisor.runtimeState.value.status === 'ready'
    && options.canSendDraft.value
    && !options.composerTarget.blockedSubmission.value
    && !options.archived?.value
    && options.modelSelection.selectedModel.value !== null
    && (!options.activeRun.value || targetKind.value === 'conversation_branch' || targetKind.value === 'message_followup')
    && !isSending.value
    && !options.isUpdatingPermissionSettings.value,
  )

  async function send(payload: ChatComposerSubmitPayload | string) {
    if (isDisposed || !canSend.value)
      return false
    const userContent = typeof payload === 'string' ? undefined : payload.userContent
    const content = typeof payload === 'string' ? payload : payload.content
    if (userContent)
      options.drafts.setUserContent(userContent)
    const resourceIds = userContent
      ? getBuddyUserContentResourceIds(userContent)
      : options.drafts.resourceIdsForDraft(options.drafts.draftId.value)
    const contextItems: ReadonlyArray<LocalPromptContextItem> = userContent
      ? userContent.body.flatMap(paragraph => paragraph.content.flatMap(node => node.type === 'prompt_directive' ? [{ kind: node.directive === 'skill' ? 'skill' as const : 'slashCommand' as const, value: node.value }] : []))
      : []
    const currentContent = userContent ?? options.drafts.snapshot(options.draftScopeKey.value).content
    const hasQuotes = Boolean(currentContent.quotes?.length || currentContent.resourceQuotes?.length)
    // Action commands replace the draft with a bare directive, so any material the run cannot use
    // has to be refused instead of silently dropped on the way to the server-side validation.
    const hasMaterials = Boolean(resourceIds.length || hasQuotes || currentContent.sessionReferences?.length)
    if (!content.trim() && !resourceIds.length && !hasQuotes)
      return false
    const command = parseBuddyChatCommand(content)
    const isRunCommand = Boolean(command && isBuddyRunChatCommand(command.name))
    if (isRunCommand && (hasMaterials || options.composerTarget.current.value.kind === 'message_followup')) {
      options.setErrorMessage(options.unavailableCommandMessage())
      return false
    }
    if (isRunCommand && (options.activeRun.value || options.actorInput?.target.value || stoppingRunId.value))
      return false
    if (isRunCommand && command)
      return executeActionCommand(command, contextItems)

    const buddyId = options.getNewBuddyId?.()
    const branchInput = targetKind.value === 'conversation_branch'
    const inputDelivery = branchInput ? options.actorInput?.delivery.value : undefined
    const submittedDelivery = inputDelivery
      ? {
          mode: inputDelivery.mode,
          actorId: inputDelivery.actorId,
          target: inputDelivery.target ? { ...inputDelivery.target } : null,
        }
      : undefined
    const mailboxTarget = submittedDelivery?.mode === 'current' ? options.actorInput?.mailboxTarget.value ?? null : null
    const requiresTextAnswer = submittedDelivery?.mode === 'current' && options.actorInput?.execution.value?.canAnswer && !isExecutionTextInput(currentContent)
    let sendingToMailbox = false
    let operationKey: string | undefined
    let submitted: ChatDraftSnapshot | undefined
    const sourceScopeKey = options.draftScopeKey.value
    const submittedDraft = options.drafts.snapshot(sourceScopeKey)
    const initialConfiguration = draftSubmissionConfiguration(submittedDraft)
    const submittedConfiguration = draftSubmissionConfiguration({
      ...submittedDraft,
      approvalPolicy: options.approvalPolicy.value,
      executionProfile: options.executionProfile.value,
    })
    const navigationVersion = options.session.generation()
    const isSourceViewCurrent = () => !isDisposed && options.session.isCurrent(navigationVersion)
      && options.draftScopeKey.value === sourceScopeKey
    isSending.value = true
    try {
      if (!await options.flushModelSelection() || isDisposed)
        return false
      const modelReadyDraft = options.drafts.snapshot(sourceScopeKey)
      const modelReadyConfiguration = draftSubmissionConfiguration(modelReadyDraft)
      if (
        modelReadyDraft.draftId !== submittedDraft.draftId
        || modelReadyDraft.editorSessionId !== submittedDraft.editorSessionId
        || JSON.stringify(modelReadyDraft.content) !== JSON.stringify(submittedDraft.content)
        || (modelReadyConfiguration !== initialConfiguration && modelReadyConfiguration !== submittedConfiguration)
      ) {
        if (isSourceViewCurrent())
          options.setErrorMessage(options.draftChangedMessage())
        return false
      }
      if (isSourceViewCurrent())
        options.setErrorMessage(null)
      if (!await options.persistWorkspaceState() || options.archived?.value)
        return false
      const confirmedDraft = options.drafts.snapshot(sourceScopeKey)
      if (!options.drafts.isPersisted(confirmedDraft) || draftSubmissionConfiguration(confirmedDraft) !== submittedConfiguration) {
        if (isSourceViewCurrent())
          options.setErrorMessage(options.draftChangedMessage())
        return false
      }
      const expectedRevision = confirmedDraft.revision!
      operationKey = `turn:${JSON.stringify([confirmedDraft.draftId, expectedRevision, buddyId, submittedDelivery?.actorId])}`
      const pending = pendingDeliveries.get(operationKey)
      if (!pending && requiresTextAnswer) {
        if (isSourceViewCurrent())
          options.setErrorMessage(translateBuddy(options.language.value, 'desktop.chat.inputDeliveryAnswerTextOnly'))
        return false
      }
      const context = pending ?? {
        delivery: submittedDelivery,
        mailboxTarget,
        enqueue: branchInput && Boolean(submittedDelivery?.target || stoppingRunId.value || options.activeRun.value || queue.queuedMessages.value.length),
      }
      pendingDeliveries.set(operationKey, context)
      const { delivery } = context
      if (context.mailboxTarget) {
        sendingToMailbox = true
        if (!options.api.executions)
          throw new Error('Execution input service unavailable')
        const remote = await options.api.executions.sendDraft({ ...context.mailboxTarget, draftId: confirmedDraft.draftId, expectedRevision, delivery })
        pendingDeliveries.delete(operationKey)
        if (!remote) {
          if (isSourceViewCurrent())
            options.setErrorMessage(translateBuddy(options.language.value, 'desktop.chat.inputDeliveryTargetUnavailable'))
          return false
        }
        options.drafts.confirmOpen(confirmedDraft, remote)
        if (isSourceViewCurrent())
          submissionRevision.value += 1
        return true
      }
      submitted = confirmedDraft
      const requestId = requestIds.resolve(operationKey)
      if (context.enqueue) {
        const result = await options.composerTarget.submit(requestId, confirmedDraft, () => options.api.chat.enqueue({ draftId: confirmedDraft.draftId, expectedRevision, requestId, ...(delivery ? { delivery } : {}) }))
        if (result && !result.draftReceipt)
          throw new Error('Queued turn did not commit its Composer draft')
        requestIds.release(operationKey)
        pendingDeliveries.delete(operationKey)
        if (!result?.draftReceipt)
          return true
        options.composerTarget.complete(result.draftReceipt, `conversation:${result.conversationId}:${result.branchId}`, sourceScopeKey, confirmedDraft, result.recoveryId)
        if (isSourceViewCurrent()) {
          submissionRevision.value += 1
          void queue.refreshQueue().catch(() => {})
        }
        return true
      }
      const result = await options.composerTarget.submit(requestId, confirmedDraft, () => options.api.chat.startTurn({
        ...(buddyId ? { buddyId } : {}),
        ...(delivery ? { delivery } : {}),
        draftId: confirmedDraft.draftId,
        expectedRevision,
        requestId,
      }))
      if (result && !result.draftReceipt)
        throw new Error('Turn did not commit its Composer draft')
      requestIds.release(operationKey)
      pendingDeliveries.delete(operationKey)
      if (!result?.draftReceipt)
        return true
      const sourceViewIsCurrent = isSourceViewCurrent()
      const targetScopeKey = `conversation:${result.conversationId}:${result.branchId}`
      const source = parseDraftScopeKey(confirmedDraft.targetKey)
      const acknowledged = options.composerTarget.complete(result.draftReceipt, targetScopeKey, sourceScopeKey, confirmedDraft, result.recoveryId)
      options.onDraftCommitted?.(result.draftReceipt.draftId, result.conversationId)
      if (sourceViewIsCurrent && (acknowledged || source.kind === 'task' || sourceScopeKey === targetScopeKey)) {
        options.session.acceptTurn(result.conversationId, result.branchId)
        if (!options.session.branches.value.some(
          branch => branch.id === result.branchId,
        )) {
          options.session.upsertBranch({
            conversationId: result.conversationId,
            createdAt: result.run.startedAt,
            forkedFromMessageId: source.kind === 'message_followup' ? source.assistantMessageId : null,
            id: result.branchId,
            parentBranchId: source.kind === 'message_followup' ? source.branchId : null,
          })
        }
        options.runSync.applyRunStart(result)
        submissionRevision.value += 1
      }
      if (result.run.status === 'failed' || result.run.status === 'cancelled') {
        if (sourceViewIsCurrent) {
          options.setErrorMessage(options.getRunTerminationMessage(result.run.errorCode))
        }
      }
      refreshTaskIndex()
      void options.persistWorkspaceState()
      return true
    }
    catch (error) {
      const failure = readChatCommandFailure(error)
      const mailboxRejected = sendingToMailbox && !failure?.disposition && (failure?.code === 'INPUT_DELIVERY_TARGET_UNAVAILABLE' || failure?.code === 'INPUT_DELIVERY_INCOMPATIBLE' || failure?.code === 'DRAFT_CONFLICT')
      if (operationKey && (failure?.disposition === 'not_applied' || mailboxRejected)) {
        requestIds.release(operationKey)
        pendingDeliveries.delete(operationKey)
      }
      if (isSourceViewCurrent())
        reportSubmissionError(error, submitted, operationKey)
      return false
    }
    finally {
      isSending.value = false
    }
  }

  function reportSubmissionError(error: unknown, draft?: ChatDraftSnapshot, operationKey?: string) {
    const failure = readChatCommandFailure(error)
    if (operationKey && draft && failure?.disposition === 'indeterminate' && failure.recoveryId) {
      options.composerTarget.pending.value = {
        id: failure.recoveryId,
        draft,
        release: () => {
          requestIds.release(operationKey)
          pendingDeliveries.delete(operationKey)
        },
      }
      return
    }
    if (failure?.disposition === 'not_applied' && options.composerTarget.checkingSubmission.value) {
      options.composerTarget.pending.value = null
    }
    setNormalizedError(error)
  }

  async function executeActionCommand(
    command: ParsedBuddyChatCommand,
    contextItems: ReadonlyArray<LocalPromptContextItem>,
  ): Promise<boolean> {
    const conversationId = options.session.activeConversationId.value
    const branchId = options.session.activeBranchId.value
    const commandItems = contextItems.filter(item => item.kind === 'slashCommand')
    if (
      !conversationId
      || !branchId
      || contextItems.some(item => item.kind !== 'slashCommand')
      || commandItems.length > 1
      || (commandItems[0] && commandItems[0].value !== `/${command.name}`)
    ) {
      options.setErrorMessage(options.unavailableCommandMessage())
      return false
    }
    options.drafts.setUserContent(createActionCommandContent(command))

    let operationKey: string | undefined
    let submitted: ChatDraftSnapshot | undefined
    const sourceScopeKey = options.draftScopeKey.value
    const navigationVersion = options.session.generation()
    const isSourceViewCurrent = () => !isDisposed && options.draftScopeKey.value === sourceScopeKey
      && options.session.isCurrent(navigationVersion, conversationId, branchId)
    isSending.value = true
    options.setErrorMessage(null)
    try {
      if (!await options.persistWorkspaceState() || options.archived?.value)
        return false
      const confirmedDraft = options.drafts.snapshot(sourceScopeKey)
      if (!options.drafts.isPersisted(confirmedDraft)) {
        if (isSourceViewCurrent())
          options.setErrorMessage(options.draftChangedMessage())
        return false
      }
      const expectedRevision = confirmedDraft.revision!
      operationKey = `command:${confirmedDraft.draftId}:${expectedRevision}`
      const requestId = requestIds.resolve(operationKey)
      submitted = confirmedDraft
      const result = await options.composerTarget.submit(requestId, confirmedDraft, () => options.api.chat.executeCommand({
        draftId: confirmedDraft.draftId,
        expectedRevision,
        requestId,
      }))
      if (result && !result.draftReceipt)
        throw new Error('Command did not commit its Composer draft')
      requestIds.release(operationKey)
      if (!result?.draftReceipt || result.conversationId !== conversationId || result.branchId !== branchId)
        return true
      options.composerTarget.complete(result.draftReceipt, sourceScopeKey, sourceScopeKey, confirmedDraft, result.recoveryId)
      if (isSourceViewCurrent()) {
        options.onActionCommandRunStarted(result.runId)
        options.runSync.applyRunStart(result)
        submissionRevision.value += 1
      }
      if (result.run.status === 'failed' || result.run.status === 'cancelled') {
        if (
          isSourceViewCurrent()
          && result.run.errorCode !== 'CONTEXT_COMPACTION_NOT_NEEDED'
        ) {
          options.setErrorMessage(options.getRunTerminationMessage(result.run.errorCode))
        }
      }
      refreshTaskIndex()
      void options.persistWorkspaceState()
      return true
    }
    catch (error) {
      if (operationKey && readChatCommandFailure(error)?.disposition === 'not_applied')
        requestIds.release(operationKey)
      if (isSourceViewCurrent())
        reportSubmissionError(error, submitted, operationKey)
      return false
    }
    finally {
      isSending.value = false
    }
  }

  async function cancelActiveRun() {
    const run = options.activeRun.value
    if (!run || isDisposed || pendingCancellations.has(run.id))
      return
    pendingCancellations.set(run.id, run)
    const navigationVersion = options.session.generation()
    let sourceViewChanged = false
    const stopWatchingView = watch(
      () => [
        options.session.activeConversationId.value,
        options.session.activeBranchId.value,
        options.draftScopeKey.value,
      ],
      () => sourceViewChanged = true,
      { flush: 'sync' },
    )
    pendingCancellationWatches.add(stopWatchingView)
    const isSourceViewCurrent = () => !isDisposed && !sourceViewChanged
      && options.session.isCurrent(navigationVersion)
    try {
      const cancelled = await (run.generation === undefined ? options.api.chat.cancel(run.id) : options.api.chat.cancel(run.id, run.generation))
      // A running acknowledgement can arrive after the terminal event.
      if (isSourceViewCurrent() && cancelled.status !== 'running' && cancelled.status !== 'queued')
        options.runSync.upsertRuns([cancelled])
    }
    catch (error) {
      if (isSourceViewCurrent())
        setNormalizedError(error)
    }
    finally {
      stopWatchingView()
      pendingCancellationWatches.delete(stopWatchingView)
      pendingCancellations.delete(run.id)
    }
  }

  function refreshTaskIndex() {
    void options.taskIndexData.refreshIndex().catch(() => {})
  }

  function setNormalizedError(error: unknown) {
    options.setErrorMessage(resolveLocalChatErrorMessage(error, options.language.value))
  }

  return {
    ...queue,
    canSend: readonly(canSend),
    cancelActiveRun,
    stoppingRunId: readonly(stoppingRunId),
    isSending: readonly(isSending),
    submissionRevision: readonly(submissionRevision),
    send,
  }
}

function draftSubmissionConfiguration(draft: ChatDraftSnapshot): string {
  const model = draft.modelSelection
  const participants = draft.participants
  return JSON.stringify([
    draft.approvalPolicy,
    draft.executionProfile,
    participants ? [participants.leaderId, participants.actorIds] : null,
    getBuddyUserContentActorReferences(draft.content).map(actor => actor.actorId),
    model ? [model.providerId, model.modelId, model.reasoning, model.serviceTier] : null,
  ])
}

function createActionCommandContent(
  command: ParsedBuddyChatCommand,
): BuddyUserContentV1 {
  return {
    body: [{
      content: [
        {
          commandMode: 'action',
          directive: 'slash_command',
          type: 'prompt_directive',
          value: `/${command.name}`,
        },
        ...(command.arguments
          ? [{ text: ` ${command.arguments}`, type: 'text' as const }]
          : []),
      ],
      type: 'paragraph',
    }],
    panelResourceIds: [],
    version: 1,
  }
}
