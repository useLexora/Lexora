import type { LocalChatApi } from '@buddy-electron/shared/localChatApi'
import type { BuddyUserContentV1 } from '@buddy-shared/conversation/buddyUserContent'
import type { LocalTurnStart } from '@buddy-shared/conversation/chatApi'

import type { BuddyComposerSource } from '@buddy-shared/conversation/composerResource'
import type { LocalConversation, LocalConversationBranch } from '@buddy-shared/conversation/conversationApi'
import type { LocalRun } from '@buddy-shared/runs/runApi'
import type { ComposerTarget } from '../composer/useComposerTarget'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import type { ChatComposerSubmitPayload } from '@/modules/prompt-input'
import type { ChatSession } from '@/modules/tasks/state/conversations/useChatSession'
import type { ChatDrafts, TaskModelSelection } from '@/modules/tasks/state/drafts/typing'
import type { ChatRunSync } from '@/modules/tasks/state/runs/typing'
import type { TaskIndexData } from '@/modules/tasks/state/task-index/useTaskIndexData'
import type { RuntimeSupervisorStore } from '@/platform/runtime/useRuntimeSupervisorStore'
import { createBuddyUserContent } from '@buddy-shared/conversation/buddyUserContent'
import { buddyComposerDraftScopeKey } from '@buddy-shared/conversation/composerDraft'
import { computed, readonly, shallowRef } from 'vue'
import {
  createRequestFingerprint,
  createRequestIdRegistry,
} from '@/modules/tasks/model/requests/chatRequestIdentity'
import { resolveLocalChatErrorMessage } from '@/shared/lib/localChatError'
import { getChatMessageText, getChatMessageUserContent } from '../../model/transcript/chatMessageContent'

interface ValueRef<T> {
  readonly value: T
}

export interface UseChatBranchMutationsOptions {
  flushModelSelection?: () => Promise<boolean>
  openBranch?: (conversationId: string, branchId: string, options?: { editMessageId?: string, beside?: boolean, canvasNodeId?: string }) => Promise<boolean>
  activeRun: ValueRef<LocalRun | null>
  activeConversation?: ValueRef<LocalConversation | null>
  api: {
    chat: Pick<LocalChatApi['chat'], 'editUserMessage' | 'regenerateAssistant'>
    conversations: Pick<LocalChatApi['conversations'], 'getNodeDetail'>
  }
  canSendDraft: ValueRef<boolean>
  composerTarget: ComposerTarget
  drafts: Pick<ChatDrafts, | 'draftId'
  | 'isPersisted'
  | 'setUserContent'
  | 'snapshot'>
  taskIndexData: Pick<TaskIndexData, 'applyConversation' | 'refreshIndex' | 'updateConversationBranch'>
  session: Pick<ChatSession, | 'activeBranchId'
  | 'activeConversationId'
  | 'branches'
  | 'generation'
  | 'isCurrent'
  | 'setActiveBranch'
  | 'upsertBranch'>
  isSending: ValueRef<boolean>
  isUpdatingPermissionSettings: ValueRef<boolean>
  language: ValueRef<BuddyLocale>
  modelSelection: Pick<TaskModelSelection, 'selectedModel'>
  refreshBranches: () => Promise<void>
  persistWorkspaceState: () => Promise<boolean>
  runSync: Pick<ChatRunSync, 'applyEditedTurn' | 'applyRegeneratedTurn' | 'messages' | 'refreshActiveConversation'>
  selectComposerSource: (source: BuddyComposerSource, draftId?: string) => Promise<string | null>
  runtimeSupervisor: Pick<RuntimeSupervisorStore, 'runtimeState'>
  setErrorMessage: (message: string | null) => void
}

export function useChatBranchMutations(options: UseChatBranchMutationsOptions) {
  const isMutatingBranch = shallowRef(false)
  const editingMessage = options.composerTarget.editing
  const requestIds = createRequestIdRegistry()
  const branchActionsReady = computed(() =>
    options.runtimeSupervisor.runtimeState.value.status === 'ready'
    && !options.activeConversation?.value?.archivedAt
    && options.session.activeConversationId.value !== null
    && options.session.activeBranchId.value !== null
    && !isMutatingBranch.value
    && !options.isSending.value
    && !options.isUpdatingPermissionSettings.value,
  )
  const canRunBranchMutation = computed(() => branchActionsReady.value && !options.activeRun.value)
  const canMutateBranch = computed(() => canRunBranchMutation.value && editingMessage.value === null)
  const canForkBranch = computed(() => branchActionsReady.value && editingMessage.value === null)

  async function activateBranch(branchId: string, beside = false, canvasNodeId?: string) {
    const conversationId = options.session.activeConversationId.value
    if (!conversationId || isMutatingBranch.value || options.isSending.value || editingMessage.value)
      return false
    if (branchId === options.session.activeBranchId.value) {
      options.composerTarget.cancelFollowup()
      return true
    }
    if (!options.session.branches.value.some(branch => branch.id === branchId))
      return false

    options.composerTarget.cancelFollowup()
    const navigationVersion = options.session.generation()
    const sourceBranchId = options.session.activeBranchId.value
    const isSourceViewCurrent = () => options.session.isCurrent(
      navigationVersion,
      conversationId,
    ) && options.session.activeBranchId.value === sourceBranchId
    isMutatingBranch.value = true
    let ownsMutation = true
    options.setErrorMessage(null)
    try {
      if (!await options.persistWorkspaceState() || !isSourceViewCurrent())
        return false
      if (options.openBranch) {
        isMutatingBranch.value = false
        ownsMutation = false
        return await options.openBranch(conversationId, branchId, { beside, ...(canvasNodeId ? { canvasNodeId } : {}) })
      }
      options.session.setActiveBranch(branchId)
      await refreshAcceptedBranchState(conversationId)
      return true
    }
    catch (error) {
      if (isSourceViewCurrent())
        setNormalizedError(error)
      return false
    }
    finally {
      if (ownsMutation)
        isMutatingBranch.value = false
    }
  }

  async function editUserMessage(userMessageId: string, sourceBranchId?: string) {
    const conversationId = options.session.activeConversationId.value
    if (!conversationId || !canMutateBranch.value)
      return false
    if (sourceBranchId && sourceBranchId !== options.session.activeBranchId.value) {
      if (options.openBranch) {
        const generation = options.session.generation()
        const previousBranchId = options.session.activeBranchId.value
        if (!options.session.branches.value.some(branch => branch.id === sourceBranchId)
          || !await options.persistWorkspaceState()
          || !options.session.isCurrent(generation, conversationId, previousBranchId ?? undefined)) {
          return false
        }
        return options.openBranch(conversationId, sourceBranchId, { editMessageId: userMessageId })
      }
      const generation = options.session.generation()
      if (!await options.persistWorkspaceState() || !options.session.isCurrent(generation, conversationId)
        || !await activateBranch(sourceBranchId) || options.session.activeConversationId.value !== conversationId
        || options.session.activeBranchId.value !== sourceBranchId) {
        return false
      }
    }
    const parentBranchId = options.session.activeBranchId.value
    if (!parentBranchId || !canMutateBranch.value)
      return false
    let sourceMessage = options.runSync.messages.value.find(message => message.id === userMessageId)
    if (!sourceMessage) {
      const generation = options.session.generation()
      isMutatingBranch.value = true
      options.setErrorMessage(null)
      try {
        const detail = await options.api.conversations.getNodeDetail({ conversationId, kind: 'question', messageId: userMessageId })
        if (!options.session.isCurrent(generation, conversationId, parentBranchId))
          return false
        const item = detail.items.find(item => item.kind === 'message' && item.id === userMessageId)
        sourceMessage = item?.kind === 'message' ? item : undefined
      }
      catch (error) {
        if (options.session.isCurrent(generation, conversationId, parentBranchId))
          setNormalizedError(error)
        return false
      }
      finally {
        isMutatingBranch.value = false
      }
    }
    const selectedModel = options.modelSelection.selectedModel.value
    if (
      !conversationId
      || !parentBranchId
      || sourceMessage?.role !== 'user'
      || !selectedModel
      || !canMutateBranch.value
    ) {
      return false
    }
    const sourceContent = getChatMessageUserContent(sourceMessage)
    const sourceUserContent = sourceContent?.userContent
      ?? createBuddyUserContent(getChatMessageText(sourceMessage))
    const target = { kind: 'message_edit' as const, conversationId, branchId: parentBranchId, userMessageId }
    const editScopeKey = buddyComposerDraftScopeKey(target)
    if (!options.composerTarget.beginEdit(target, withoutResourceReferences(sourceUserContent)))
      return false
    const editDraftId = options.drafts.draftId.value
    const navigationVersion = options.session.generation()
    const isSourceViewCurrent = () => options.session.isCurrent(
      navigationVersion,
      conversationId,
      parentBranchId,
    ) && options.composerTarget.editing.value?.userMessageId === userMessageId
    isMutatingBranch.value = true
    options.setErrorMessage(null)
    const resourceIdMap = new Map<string, string>()
    try {
      if (!await options.persistWorkspaceState()) {
        options.composerTarget.cancel(editScopeKey)
        return false
      }
      if (!isSourceViewCurrent()) {
        options.composerTarget.cancel(editScopeKey)
        return false
      }
      for (const snapshot of sourceContent?.resourceSnapshots ?? []) {
        const selected = await options.selectComposerSource({
          resourceId: snapshot.resourceId,
          branchId: parentBranchId,
          conversationId,
          messageId: userMessageId,
        }, editDraftId)
        if (!selected)
          throw new Error('Source message resource could not be selected')
        if (!isSourceViewCurrent()) {
          options.composerTarget.cancel(editScopeKey)
          return false
        }
        resourceIdMap.set(snapshot.resourceId, selected)
      }
      options.drafts.setUserContent(remapUserContentResources(sourceUserContent, resourceIdMap))
      if (!await options.persistWorkspaceState() || !isSourceViewCurrent()) {
        options.composerTarget.cancel(editScopeKey)
        return false
      }
      return true
    }
    catch (error) {
      options.composerTarget.cancel(editScopeKey)
      if (isSourceViewCurrent())
        setNormalizedError(error)
      return false
    }
    finally {
      isMutatingBranch.value = false
    }
  }

  function cancelEditUserMessage() {
    const editing = editingMessage.value
    if (!editing)
      return false
    options.composerTarget.cancel(buddyComposerDraftScopeKey(editing))
    return true
  }

  async function submitEditedMessage(payload: ChatComposerSubmitPayload) {
    const editing = editingMessage.value
    if (
      !editing
      || !canRunBranchMutation.value
      || !options.canSendDraft.value
      || !options.modelSelection.selectedModel.value
    ) {
      return false
    }
    const { conversationId, branchId: parentBranchId, userMessageId } = editing
    const editScopeKey = buddyComposerDraftScopeKey(editing)
    const sourceIndex = options.runSync.messages.value.findIndex(message => message.id === userMessageId)
    const forkedFromMessageId = sourceIndex > 0 ? options.runSync.messages.value[sourceIndex - 1]!.id : null
    if (
      options.session.activeConversationId.value !== conversationId
      || options.session.activeBranchId.value !== parentBranchId
    ) {
      return false
    }
    const navigationVersion = options.session.generation()
    const isSourceViewCurrent = () => options.session.isCurrent(navigationVersion, conversationId, parentBranchId)
    isMutatingBranch.value = true
    options.setErrorMessage(null)
    try {
      options.drafts.setUserContent(payload.userContent ?? createBuddyUserContent(payload.content))
      if (!await options.persistWorkspaceState() || !isSourceViewCurrent() || editingMessage.value !== editing || options.activeConversation?.value?.archivedAt)
        return false
      const draft = options.drafts.snapshot(editScopeKey)
      if (!options.drafts.isPersisted(draft))
        return false
      const requestInput = {
        conversationId,
        draftId: draft.draftId,
        expectedRevision: draft.revision!,
        userMessageId,
      }
      const operationKey = `edit:${await createRequestFingerprint(requestInput)}`
      const requestId = requestIds.resolve(operationKey)
      if (options.activeConversation?.value?.archivedAt || !isSourceViewCurrent())
        return false
      const turn = await options.api.chat.editUserMessage({ ...requestInput, requestId })
      if (!turn.draftReceipt)
        throw new Error('Edited turn did not commit its Composer draft')
      requestIds.release(operationKey)
      const branch: LocalConversationBranch = {
        conversationId,
        createdAt: turn.run.startedAt,
        forkedFromMessageId,
        id: turn.branchId,
        parentBranchId: forkedFromMessageId ? parentBranchId : null,
      }
      if (!options.composerTarget.complete(
        turn.draftReceipt,
        `conversation:${conversationId}:${turn.branchId}`,
        editScopeKey,
      )) {
        throw new Error('Edited Composer draft receipt did not match the active edit')
      }
      if (!isSourceViewCurrent()) {
        void options.taskIndexData.refreshIndex().catch(() => {})
        return true
      }
      options.session.setActiveBranch(turn.branchId)
      if (sourceIndex >= 0)
        options.session.upsertBranch(branch)
      options.taskIndexData.updateConversationBranch(
        conversationId,
        turn.branchId,
        turn.run.startedAt,
      )
      options.runSync.applyEditedTurn(turn, userMessageId)
      refreshBranchStateAfterMutation(conversationId, sourceIndex < 0)
      return true
    }
    catch (error) {
      if (isSourceViewCurrent())
        setNormalizedError(error)
      return false
    }
    finally {
      isMutatingBranch.value = false
    }
  }

  async function regenerateAssistant(sourceRunId: string, beforeApply?: (turn: LocalTurnStart) => void) {
    const conversationId = options.session.activeConversationId.value
    const parentBranchId = options.session.activeBranchId.value
    if (!conversationId || !parentBranchId || !canMutateBranch.value)
      return false

    options.composerTarget.cancelFollowup()
    const navigationVersion = options.session.generation()
    const isSourceViewCurrent = () => options.session.isCurrent(
      navigationVersion,
      conversationId,
      parentBranchId,
    )
    const operationKey = `regenerate:${conversationId}:${parentBranchId}:${sourceRunId}`
    const requestId = requestIds.resolve(operationKey)
    isMutatingBranch.value = true
    options.setErrorMessage(null)
    try {
      if (options.flushModelSelection && !await options.flushModelSelection())
        return false
      if (!isSourceViewCurrent() || options.activeConversation?.value?.archivedAt)
        return false
      const turn = await options.api.chat.regenerateAssistant({
        conversationId,
        requestId,
        sourceRunId,
      })
      requestIds.release(operationKey)
      if (!isSourceViewCurrent()) {
        void options.taskIndexData.refreshIndex().catch(() => {})
        return true
      }
      beforeApply?.(turn)
      const branch: LocalConversationBranch = options.session.branches.value.find(branch => branch.id === turn.branchId) ?? {
        conversationId,
        createdAt: turn.run.startedAt,
        forkedFromMessageId: turn.run.triggeringMessageId,
        id: turn.branchId,
        parentBranchId,
      }
      options.session.setActiveBranch(turn.branchId)
      options.session.upsertBranch(branch)
      options.taskIndexData.updateConversationBranch(
        conversationId,
        turn.branchId,
        turn.run.startedAt,
      )
      const needsHistory = !options.runSync.messages.value.some(message => message.id === turn.run.triggeringMessageId)
      options.runSync.applyRegeneratedTurn(turn)
      refreshBranchStateAfterMutation(conversationId, needsHistory)
      return true
    }
    catch (error) {
      if (isSourceViewCurrent())
        setNormalizedError(error)
      return false
    }
    finally {
      isMutatingBranch.value = false
    }
  }

  async function refreshAcceptedBranchState(conversationId: string) {
    const results = await Promise.allSettled([
      options.refreshBranches(),
      options.runSync.refreshActiveConversation(),
      options.taskIndexData.refreshIndex(),
    ])
    const rejected = results.find(result => result.status === 'rejected')
    if (
      rejected?.status === 'rejected'
      && options.session.activeConversationId.value === conversationId
    ) {
      setNormalizedError(rejected.reason)
    }
  }

  function refreshBranchStateAfterMutation(conversationId: string, needsHistory = false) {
    void Promise.all([
      options.refreshBranches(),
      ...(needsHistory ? [options.runSync.refreshActiveConversation()] : []),
      options.taskIndexData.refreshIndex(),
    ]).catch((error) => {
      if (options.session.activeConversationId.value === conversationId)
        setNormalizedError(error)
    })
  }

  function setNormalizedError(error: unknown) {
    options.setErrorMessage(resolveLocalChatErrorMessage(error, options.language.value))
  }

  return {
    activateBranch,
    cancelEditUserMessage,
    canForkBranch: readonly(canForkBranch),
    canMutateBranch: readonly(canMutateBranch),
    editUserMessage,
    editingMessageId: computed(() => editingMessage.value?.userMessageId ?? null),
    isMutatingBranch: readonly(isMutatingBranch),
    regenerateAssistant,
    submitEditedMessage,
  }
}

function remapUserContentResources(
  content: BuddyUserContentV1,
  ids: ReadonlyMap<string, string>,
): BuddyUserContentV1 {
  return {
    ...content,
    body: content.body.map(paragraph => ({
      ...paragraph,
      content: paragraph.content.map(node => node.type === 'resource_ref'
        ? { ...node, resourceId: ids.get(node.resourceId) ?? node.resourceId }
        : node),
    })),
    panelResourceIds: content.panelResourceIds.map(id => ids.get(id) ?? id),
  }
}

function withoutResourceReferences(content: BuddyUserContentV1): BuddyUserContentV1 {
  return {
    ...content,
    body: content.body.map(paragraph => ({
      ...paragraph,
      content: paragraph.content.filter(node => node.type !== 'resource_ref'),
    })),
    panelResourceIds: [],
  }
}
