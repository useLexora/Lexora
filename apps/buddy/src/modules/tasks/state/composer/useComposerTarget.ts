import type { BuddyUserContentV1 } from '@buddy-shared/conversation/buddyUserContent'
import type { BuddyComposerDraftScope } from '@buddy-shared/conversation/composerDraft'
import type { DraftRecoveryOwner } from '@buddy-shared/conversation/draftRecovery'
import type { Ref } from 'vue'
import type { LegacySubmission } from '../../contracts'
import type { ChatDrafts, ChatDraftSnapshot, ComposerDraftReceipt } from '../drafts/typing'
import { buddyComposerDraftScopeKey } from '@buddy-shared/conversation/composerDraft'
import { computed, onScopeDispose, shallowRef, watch } from 'vue'
import { parseDraftScopeKey } from '../../model/drafts/draftScope'
import { createDraftValueFingerprint } from '../../model/drafts/draftValueFingerprint'

export type ComposerFollowupTarget = Extract<BuddyComposerDraftScope, { kind: 'message_followup' }>
type ComposerEditTarget = Extract<BuddyComposerDraftScope, { kind: 'message_edit' }>

export function useComposerTarget(options: {
  drafts: ChatDrafts
  conversationId: Readonly<Ref<string | null>>
  branchId: Readonly<Ref<string | null>>
  persist: () => Promise<boolean>
  confirmDelivery?: (id: string, delivery: { sourceKey: string, receipt: ComposerDraftReceipt, previousSession: string, nextSession: string }) => Promise<void>
  ownsOwner?: (owner: DraftRecoveryOwner) => boolean
}) {
  const current = computed(() => parseDraftScopeKey(options.drafts.targetKey.value))
  const editing = computed(() => current.value.kind === 'message_edit' ? current.value : null)
  const followup = computed(() => current.value.kind === 'message_followup' ? current.value : null)
  const pending = shallowRef<{ id: string, draft: ChatDraftSnapshot, release: () => void } | null>(null)
  const legacy = shallowRef<readonly LegacySubmission[]>([])
  const pendingHere = computed(() => {
    const draft = pending.value?.draft
    return !!draft && draft.targetKey === options.drafts.targetKey.value && options.drafts.isUnchanged(draft)
  })
  const blockedSubmission = computed(() => {
    for (const { item, openTask } of legacy.value) {
      // The Gateway can identify an old blocker even when its snapshot is incomplete.
      if (pendingHere.value && pending.value?.id === item.id)
        return { openTask }
      const input = item.draftInput
      if (!input || !item.content || item.draftId !== options.drafts.draftId.value
        || buddyComposerDraftScopeKey(input.scope) !== options.drafts.targetKey.value
        || !item.draftOwner || !options.ownsOwner?.(item.draftOwner)) {
        continue
      }
      const draft = options.drafts.findSnapshot(options.drafts.targetKey.value)
      if (draft?.revision != null && draft.revision >= Number(input.expectedRevision)
        && createDraftValueFingerprint({ ...input, content: draft.content }) === createDraftValueFingerprint({ ...input, content: item.content })) {
        return { openTask }
      }
    }
    return null
  })
  const checkingSubmission = computed(() => pendingHere.value && !blockedSubmission.value)
  let active: { commandId: string, draft: ChatDraftSnapshot, take: () => void } | undefined
  let intent = 0
  let disposed = false

  // The main process can publish the same receipt after a lost IPC reply. Only
  // that command may finish an in-flight submission; ignore its late response.
  async function submit<T>(commandId: string, draft: ChatDraftSnapshot, send: () => Promise<T>) {
    const takeover = Promise.withResolvers<undefined>()
    let taken = false
    const request = { commandId, draft, take() {
      taken = true
      takeover.resolve(undefined)
    } }
    active = request
    try {
      const result = await Promise.race([send(), takeover.promise])
      return taken ? undefined : result
    }
    catch (error) {
      if (!taken)
        throw error
    }
    finally {
      if (active === request)
        active = undefined
    }
  }

  function cancel(key = options.drafts.targetKey.value) {
    intent++
    return options.drafts.cancelIsolated(key)
  }

  function cancelFollowup() {
    intent++
    if (followup.value)
      cancel()
  }

  async function beginFollowup(target: ComposerFollowupTarget, canChange: () => boolean) {
    if (!canChange() || editing.value || target.conversationId !== options.conversationId.value)
      return false
    const requested = ++intent
    if (!await options.persist() || requested !== intent || disposed || !canChange())
      return false
    options.drafts.resumeIsolated(buddyComposerDraftScopeKey(target))
    return await options.persist() && requested === intent && !disposed
  }

  function beginEdit(target: ComposerEditTarget, content: BuddyUserContentV1) {
    if (editing.value || target.conversationId !== options.conversationId.value
      || target.branchId !== options.branchId.value) {
      return false
    }
    cancelFollowup()
    const key = buddyComposerDraftScopeKey(target)
    const draft = options.drafts.findSnapshot(key)
    if (draft && (draft.revision !== null || draft.editVersion > 0)) {
      options.drafts.resumeIsolated(key)
      return true
    }
    return options.drafts.beginIsolated(key, content)
  }

  function settle(id: string, release: boolean) {
    if (pending.value?.id !== id)
      return
    if (release)
      pending.value.release()
    pending.value = null
  }

  function complete(receipt: ComposerDraftReceipt, destinationKey: string, sourceKey: string, submitted?: ChatDraftSnapshot, recoveryId?: string) {
    const draft = options.drafts.findSnapshot(sourceKey)
    if (!draft || draft.draftId !== receipt.draftId || draft.revision !== receipt.sourceRevision
      || receipt.committedRevision !== receipt.sourceRevision + 1
      || (submitted && (submitted.targetKey !== sourceKey || submitted.draftId !== draft.draftId
        || submitted.editorSessionId !== draft.editorSessionId || submitted.revision !== draft.revision))) {
      return false
    }
    const source = parseDraftScopeKey(sourceKey)
    if (source.kind === 'conversation_branch' && sourceKey !== destinationKey)
      return false
    const accepted = source.kind === 'message_edit' || source.kind === 'message_followup'
      ? options.drafts.completeIsolated(receipt, destinationKey, sourceKey, submitted)
      : options.drafts.acknowledgeSend(receipt, destinationKey, submitted)
    if (recoveryId) {
      const next = options.drafts.findSnapshot(destinationKey)
      if (next?.draftId === receipt.draftId && next.revision === receipt.committedRevision && next.editorSessionId !== draft.editorSessionId) {
        // Failure leaves the receipt leased for background recovery; it never
        // changes the successful send into a failure or retries the command.
        void options.confirmDelivery?.(recoveryId, {
          sourceKey,
          receipt,
          previousSession: draft.editorSessionId,
          nextSession: next.editorSessionId,
        }).catch(() => {})
      }
    }
    const previous = pending.value
    if (previous?.draft.draftId === receipt.draftId && previous.draft.revision === receipt.sourceRevision)
      settle(previous.id, true)
    return accepted
  }

  watch([options.conversationId, options.branchId], () => intent++, { flush: 'sync' })
  onScopeDispose(() => {
    disposed = true
    cancel()
  })

  return {
    current,
    editing,
    followup,
    beginEdit,
    beginFollowup,
    cancel,
    cancelFollowup,
    submit,
    inFlight: (commandId: string) => active?.commandId === commandId ? active : undefined,
    complete,
    pending,
    checkingSubmission,
    blockedSubmission,
    setLegacy: (items: readonly LegacySubmission[]) => { legacy.value = items },
    settle,
  }
}

export type ComposerTarget = ReturnType<typeof useComposerTarget>
