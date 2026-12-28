import type { BuddyUserContentV1 } from '@buddy-shared/conversation/buddyUserContent'
import type { LocalComposerDraft } from '@buddy-shared/conversation/composerApi'

import type { BuddyPermissionMode, BuddyPermissionSettings } from '@buddy-shared/permissions/permissionMode'
import type { JSONContent } from '@tiptap/core'
import type { ComputedRef } from 'vue'
import type { ChatDrafts, ChatDraftSnapshot, ChatDraftState, ComposerDraftReceipt } from './typing'
import { buddyUserContentToText, createBuddyUserContent } from '@buddy-shared/conversation/buddyUserContent'
import { buddyComposerDraftScopeKey } from '@buddy-shared/conversation/composerDraft'
import { BUDDY_DEFAULT_PERMISSION_MODE, resolveBuddyPermissionSettings } from '@buddy-shared/permissions/permissionMode'
import { computed, shallowReactive, shallowRef, watch } from 'vue'
import {
  chatComposerDocumentToUserContent,
  createChatComposerContentFromText,
  getChatComposerResourceIds,
  pruneChatComposerResources,
  userContentToChatComposerDocument,
} from '@/modules/prompt-input'
import { resolveInputActors } from '../../model/composer/actorInputTarget'

import { createDraftValueFingerprint } from '../../model/drafts/draftValueFingerprint'

interface UseChatDraftsOptions {
  defaultPermissionMode?: ComputedRef<BuddyPermissionMode>
  onChange: () => void
  onLocalChange?: () => void
  targetKey: ComputedRef<string>
  defaultActorId?: () => string | null
}

export function useChatDrafts(options: UseChatDraftsOptions): ChatDrafts {
  const draftsByScope = shallowReactive(new Map<string, ChatDraftState>())
  const isolatedDraft = shallowRef<{ sourceKey: string, targetKey: string } | null>(null)
  watch(options.targetKey, () => isolatedDraft.value = null, { flush: 'sync' })
  const activeTargetKey = computed(() => (
    isolatedDraft.value?.sourceKey === options.targetKey.value
      ? isolatedDraft.value.targetKey
      : options.targetKey.value
  ))
  watch(
    () => [activeTargetKey.value, draftsByScope.has(activeTargetKey.value)] as const,
    ([key, exists]) => {
      if (!exists)
        draftsByScope.set(key, emptyDraft(key, options.defaultPermissionMode?.value))
    },
    { flush: 'sync', immediate: true },
  )
  const currentDraft = computed(() => load(activeTargetKey.value))
  const content = computed(() => currentDraft.value.content)
  const composerContent = computed(() => userContentToChatComposerDocument(content.value))
  const draft = computed(() => buddyUserContentToText(currentDraft.value.content))
  const draftId = computed(() => currentDraft.value.draftId)
  const editorKey = computed(() => currentDraft.value.editorSessionId)
  const approvalPolicy = computed(() => currentDraft.value.approvalPolicy)
  const executionProfile = computed(() => currentDraft.value.executionProfile)

  function updateComposerContent(text: string, value: JSONContent | null) {
    const document = value ?? createChatComposerContentFromText(text)
    updateCurrentDraft({ content: chatComposerDocumentToUserContent(document) })
  }

  function updateCurrentDraft(value: Partial<ChatDraftState>) {
    updateDraft(activeTargetKey.value, value)
  }

  function updateDraft(targetKey: string, value: Partial<ChatDraftState>) {
    const current = load(targetKey)
    draftsByScope.set(targetKey, {
      ...current,
      ...(value.content && value.modelSelection === undefined && actorTarget(value.content) !== actorTarget(current.content) ? { modelSelection: null } : {}),
      ...value,
      editVersion: current.editVersion + 1,
    })
    options.onChange()
  }

  function actorTarget(content: BuddyUserContentV1) {
    return resolveInputActors(content, options.defaultActorId?.() ?? null).actorId
  }

  function load(key: string): ChatDraftState {
    const existing = draftsByScope.get(key)
    if (existing)
      return existing
    const value = emptyDraft(key, options.defaultPermissionMode?.value)
    draftsByScope.set(key, value)
    return value
  }

  function findDraft(draftId: string) {
    return [...draftsByScope.entries()].find(([, value]) => value.draftId === draftId)
  }

  function updateSourceDocument(draftId: string, transform: (document: JSONContent) => JSONContent) {
    const source = findDraft(draftId)
    if (!source)
      return
    const [key, current] = source
    const content = chatComposerDocumentToUserContent(
      transform(userContentToChatComposerDocument(current.content)),
    )
    if (JSON.stringify(content) === JSON.stringify(current.content))
      return
    draftsByScope.set(key, {
      ...current,
      content,
      editVersion: current.editVersion + 1,
    })
    options.onChange()
  }

  function snapshot(targetKey: string): ChatDraftSnapshot {
    return cloneSnapshot(targetKey, load(targetKey))
  }

  function confirmRemote(
    submitted: ChatDraftSnapshot,
    remote: LocalComposerDraft,
    replaceContent: boolean,
  ) {
    const key = submitted.targetKey
    const current = draftsByScope.get(key)
    if (current?.draftId !== submitted.draftId || current.editorSessionId !== submitted.editorSessionId)
      return false
    if (current.draftId === remote.draftId && current.revision !== null && remote.revision < current.revision)
      return false
    const unchanged = current.editorSessionId === submitted.editorSessionId
      && current.editVersion === submitted.editVersion
    draftsByScope.set(key, {
      ...current,
      ...(replaceContent && unchanged
        ? {
            approvalPolicy: remote.executionConfig.approvalPolicy,
            content: cloneContent(remote.content),
            editorSessionId: current.draftId === remote.draftId ? current.editorSessionId : crypto.randomUUID(),
            executionProfile: remote.executionConfig.executionProfile,
            modelSelection: remote.modelSelection,
            participants: remote.participants,
          }
        : {}),
      confirmedSnapshot: createDraftValueFingerprint(remote),
      draftId: remote.draftId,
      revision: remote.revision,
      ...(remote.slotRevision !== undefined ? { slotRevision: remote.slotRevision } : {}),
    })
    options.onLocalChange?.()
    return true
  }

  return {
    acknowledgeSend(receipt: ComposerDraftReceipt, targetKey: string) {
      const source = findDraft(receipt.draftId)
      if (!source)
        return false
      const [sourceKey, current] = source
      if (current.revision !== receipt.sourceRevision)
        return current.revision === receipt.committedRevision
      const wasConfirmed = current.confirmedSnapshot === stateValueFingerprint(current)
      const empty = createBuddyUserContent()
      const destination = draftsByScope.get(targetKey)
      const key = destination && destination.draftId !== current.draftId ? sourceKey : targetKey
      if (sourceKey.startsWith('draft:') && sourceKey === options.targetKey.value && sourceKey !== key)
        isolatedDraft.value = { sourceKey, targetKey: key }
      if (sourceKey !== key)
        draftsByScope.delete(sourceKey)
      const next = {
        ...current,
        confirmedSnapshot: stateValueFingerprint({ ...current, content: empty }),
        content: wasConfirmed ? empty : current.content,
        modelSelection: wasConfirmed && actorTarget(empty) !== actorTarget(current.content) ? null : current.modelSelection,
        editorSessionId: crypto.randomUUID(),
        editVersion: current.editVersion + (wasConfirmed ? 1 : 0),
        revision: receipt.committedRevision,
      }
      draftsByScope.set(key, next)
      if (!wasConfirmed || next.modelSelection !== current.modelSelection)
        options.onChange()
      options.onLocalChange?.()
      return wasConfirmed
    },
    appendResourcePanel(draftId: string, resourceIds: readonly string[], editorSessionId?: string) {
      if (editorSessionId && findDraft(draftId)?.[1].editorSessionId !== editorSessionId)
        return
      updateSourceDocument(draftId, document => ({
        ...document,
        attrs: {
          ...document.attrs,
          panelResourceIds: [
            ...new Set([...(document.attrs?.panelResourceIds ?? []), ...resourceIds]),
          ],
        },
      }))
    },
    approvalPolicy,
    composerContent,
    openSavedEdit(remote) {
      const scope = remote.scope
      if (scope.kind !== 'message_edit' || options.targetKey.value !== buddyComposerDraftScopeKey({ kind: 'conversation_branch', conversationId: scope.conversationId, branchId: scope.branchId }))
        return false
      const targetKey = buddyComposerDraftScopeKey(scope)
      if (isolatedDraft.value && isolatedDraft.value.targetKey !== targetKey)
        return false
      const existing = draftsByScope.get(targetKey)
      const fingerprint = createDraftValueFingerprint(remote)
      if (existing && (existing.draftId !== remote.draftId || existing.revision !== remote.revision || stateValueFingerprint(existing) !== fingerprint))
        return false
      if (!existing)
        draftsByScope.set(targetKey, fromRemote(remote))
      isolatedDraft.value = { sourceKey: options.targetKey.value, targetKey }
      return currentDraft.value.draftId === remote.draftId && stateValueFingerprint(currentDraft.value) === fingerprint
    },
    resumeIsolated(targetKey: string) {
      if (!draftsByScope.has(targetKey)) {
        const current = currentDraft.value
        draftsByScope.set(targetKey, { ...emptyDraft('', options.defaultPermissionMode?.value), approvalPolicy: current.approvalPolicy, executionProfile: current.executionProfile, modelSelection: actorTarget(createBuddyUserContent()) === actorTarget(current.content) ? current.modelSelection : null })
      }
      isolatedDraft.value = { sourceKey: options.targetKey.value, targetKey }
      options.onChange()
    },
    beginIsolated(targetKey: string, content: BuddyUserContentV1) {
      if (isolatedDraft.value)
        return false
      const current = currentDraft.value
      const existing = load(targetKey)
      draftsByScope.set(targetKey, {
        ...existing,
        approvalPolicy: current.approvalPolicy,
        content: cloneContent(content),
        editorSessionId: crypto.randomUUID(),
        editVersion: existing.editVersion + 1,
        executionProfile: current.executionProfile,
        modelSelection: actorTarget(content) === actorTarget(current.content) ? current.modelSelection : null,
      })
      isolatedDraft.value = { sourceKey: options.targetKey.value, targetKey }
      options.onChange()
      return true
    },
    cancelIsolated(targetKey: string) {
      if (isolatedDraft.value?.targetKey !== targetKey)
        return false
      isolatedDraft.value = null
      return true
    },
    completeIsolated(receipt: ComposerDraftReceipt, targetKey: string, sourceKey: string) {
      const current = draftsByScope.get(sourceKey)
      if (
        !current
        || current.draftId !== receipt.draftId
        || current.revision !== receipt.sourceRevision
      ) {
        return false
      }
      const wasConfirmed = current.confirmedSnapshot === stateValueFingerprint(current)
      const empty = createBuddyUserContent()
      if (isolatedDraft.value?.targetKey === sourceKey)
        isolatedDraft.value = null
      draftsByScope.delete(sourceKey)
      draftsByScope.set(targetKey, {
        ...current,
        confirmedSnapshot: stateValueFingerprint({ ...current, content: empty }),
        content: wasConfirmed ? empty : current.content,
        modelSelection: wasConfirmed && actorTarget(empty) !== actorTarget(current.content) ? null : current.modelSelection,
        editorSessionId: crypto.randomUUID(),
        editVersion: current.editVersion + (wasConfirmed ? 1 : 0),
        revision: receipt.committedRevision,
      })
      options.onChange()
      return true
    },
    confirmOpen(
      submitted: ChatDraftSnapshot,
      remote: LocalComposerDraft,
      preserveLocalContent = false,
    ) {
      return confirmRemote(submitted, remote, !preserveLocalContent)
    },
    confirmSave(submitted: ChatDraftSnapshot, remote: LocalComposerDraft) {
      return confirmRemote(submitted, remote, false)
    },
    async discard(key: string) {
      draftsByScope.delete(key)
      options.onChange()
    },
    async discardConversation(conversationId: string) {
      const keys = [...draftsByScope.keys()].filter(
        key => key.startsWith(`conversation:${conversationId}:`)
          || key.startsWith(`message-edit:${conversationId}:`)
          || key.startsWith(`message-followup:${conversationId}:`),
      )
      for (const key of keys)
        draftsByScope.delete(key)
      options.onChange()
    },
    content,
    draft,
    draftId,
    editorKey,
    executionProfile,
    restoreSnapshot(value) {
      const current = draftsByScope.get(value.targetKey)
      if (current && current.editVersion > 0)
        return false
      draftsByScope.set(value.targetKey, { ...value, content: cloneContent(value.content) })
      return true
    },
    hydrate(values: ReadonlyArray<{ draft: LocalComposerDraft, targetKey: string }>) {
      draftsByScope.clear()
      for (const value of values)
        draftsByScope.set(value.targetKey, fromRemote(value.draft))
      load(options.targetKey.value)
    },
    isEditorSessionCurrent(value: Pick<ChatDraftState, 'draftId' | 'editorSessionId'>) {
      return findDraft(value.draftId)?.[1].editorSessionId === value.editorSessionId
    },
    isPersisted(value: ChatDraftSnapshot) {
      return value.revision !== null && value.confirmedSnapshot === stateValueFingerprint(value)
    },
    findSnapshot(targetKey) {
      const draft = draftsByScope.get(targetKey)
      return draft && cloneSnapshot(targetKey, draft)
    },
    findUnopenedTarget(isWritable) {
      for (const [targetKey, draft] of draftsByScope) {
        if (draft.revision === null && isWritable(targetKey))
          return targetKey
      }
      return undefined
    },
    isUnchanged(value) {
      const current = draftsByScope.get(value.targetKey)
      return current?.draftId === value.draftId && current.editorSessionId === value.editorSessionId
        && current.editVersion === value.editVersion
    },
    listVersions: () => Array.from(draftsByScope, ([targetKey, { draftId, editorSessionId, editVersion }]) => ({
      targetKey,
      draftId,
      editorSessionId,
      editVersion,
    })),
    listSnapshots: () => [...draftsByScope.keys()].map(snapshot),
    load,
    modelSelection: computed(() => currentDraft.value.modelSelection),
    participants: computed(() => currentDraft.value.participants),
    setParticipants: participants => updateCurrentDraft({ participants }),
    rejectResources(draftId: string, resourceIds: readonly string[]) {
      updateSourceDocument(
        draftId,
        document => pruneChatComposerResources(document, new Set(resourceIds)),
      )
    },
    resourceIdsForDraft(draftId: string) {
      const value = findDraft(draftId)?.[1]
      return getChatComposerResourceIds(
        value ? userContentToChatComposerDocument(value.content) : null,
      )
    },
    setModelSelection(modelSelection: LocalComposerDraft['modelSelection']) {
      const current = currentDraft.value.modelSelection
      if (current === modelSelection || (current && modelSelection
        && current.modelId === modelSelection.modelId
        && current.providerId === modelSelection.providerId
        && current.reasoning === modelSelection.reasoning
        && current.serviceTier === modelSelection.serviceTier)) {
        return
      }
      updateCurrentDraft({ modelSelection })
    },
    setUserContent(content: BuddyUserContentV1) {
      if (JSON.stringify(content) === JSON.stringify(currentDraft.value.content))
        return
      updateCurrentDraft({ content: cloneContent(content) })
    },
    setPermissionSettings(settings: BuddyPermissionSettings, targetKey = activeTargetKey.value) {
      const current = load(targetKey)
      if (current.approvalPolicy === settings.approvalPolicy && current.executionProfile === settings.executionProfile)
        return
      updateDraft(targetKey, settings)
    },
    snapshot,
    targetKey: activeTargetKey,
    updateComposerContent,
  }
}

function emptyDraft(targetKey = '', mode: BuddyPermissionMode = BUDDY_DEFAULT_PERMISSION_MODE): ChatDraftState {
  const defaultSettings = resolveBuddyPermissionSettings(mode)
  return {
    approvalPolicy: defaultSettings.approvalPolicy,
    confirmedSnapshot: null,
    content: createBuddyUserContent(),
    draftId: targetKey.startsWith('draft:') ? targetKey.slice(6) : crypto.randomUUID(),
    editorSessionId: crypto.randomUUID(),
    editVersion: 0,
    executionProfile: defaultSettings.executionProfile,
    modelSelection: null,
    revision: null,
  }
}

function fromRemote(draft: LocalComposerDraft): ChatDraftState {
  return {
    approvalPolicy: draft.executionConfig.approvalPolicy,
    confirmedSnapshot: createDraftValueFingerprint(draft),
    content: cloneContent(draft.content),
    draftId: draft.draftId,
    editorSessionId: crypto.randomUUID(),
    editVersion: 0,
    executionProfile: draft.executionConfig.executionProfile,
    modelSelection: draft.modelSelection,
    participants: draft.participants,
    revision: draft.revision,
    ...(draft.slotRevision !== undefined ? { slotRevision: draft.slotRevision } : {}),
  }
}

function cloneSnapshot(targetKey: string, draft: ChatDraftState): ChatDraftSnapshot {
  return {
    ...draft,
    content: cloneContent(draft.content),
    targetKey,
  }
}

function cloneContent(content: BuddyUserContentV1): BuddyUserContentV1 {
  return JSON.parse(JSON.stringify(content)) as BuddyUserContentV1
}

function stateValueFingerprint(draft: Pick<
  ChatDraftState,
  'approvalPolicy' | 'content' | 'executionProfile' | 'modelSelection' | 'participants'
>): string {
  return createDraftValueFingerprint({
    content: draft.content,
    executionConfig: {
      approvalPolicy: draft.approvalPolicy,
      executionProfile: draft.executionProfile,
    },
    modelSelection: draft.modelSelection,
    participants: draft.participants,
  })
}
