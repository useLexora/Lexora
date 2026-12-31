import type { LexoraDesktopApi } from '@buddy-electron/shared/desktopApi'
import type { LocalComposerDraft } from '@buddy-shared/conversation/composerApi'
import type { LocalConversation } from '@buddy-shared/conversation/conversationApi'
import type { AcceptedDraftSubmission, StoredDraftSubmission } from './submissionRecovery'
import type { ChatDraftSnapshot, ChatDraftVersion, DraftRestorationChoice, DraftRestorationConflict, DraftRestorationState } from './typing'

import type { ChatSession } from '@/modules/tasks/state/conversations/useChatSession'
import type { useChatDrafts } from '@/modules/tasks/state/drafts/useChatDrafts'
import { createBuddyUserContent, getBuddyUserContentResourceIds } from '@buddy-shared/conversation/buddyUserContent'
import { buddyComposerDraftScopeKey } from '@buddy-shared/conversation/composerDraft'
import { computed, readonly, shallowRef, watch } from 'vue'
import { parseDraftScopeKey } from '../../model/drafts/draftScope'
import { createDraftValueFingerprint } from '../../model/drafts/draftValueFingerprint'
import { createDraftRecovery } from './createDraftRecovery'

interface UseTaskWorkspacePersistenceOptions {
  prepareNewDraft?: () => Promise<void>
  beforePersist?: () => Promise<void>
  api: { draftRecovery?: LexoraDesktopApi['localChat']['draftRecovery'], composerDrafts: Pick<LexoraDesktopApi['localChat']['composerDrafts'], 'lookupBranch' | 'get' | 'open' | 'save'> }
  drafts: ReturnType<typeof useChatDrafts>
  getConversation: (conversationId: string) => LocalConversation | null
  onError: (error: unknown) => void
  onDraftRestored?: (targetKey: string) => void
  initialModelSelection?: (targetKey: string) => LocalComposerDraft['modelSelection']
  session: ChatSession
}

export function useTaskWorkspacePersistence(options: UseTaskWorkspacePersistenceOptions) {
  const recovery = createDraftRecovery({ api: options.api.draftRecovery, drafts: options.drafts, onError: options.onError })
  const stopRecoveryScope = watch(options.drafts.targetKey, targetKey => recovery.restoreScope(targetKey), { flush: 'sync' })
  const restorationState = shallowRef<DraftRestorationState>('pending')
  const conflict = shallowRef<{ targetKey: string, remote: LocalComposerDraft } | null>(null)
  const restorationConflict = computed<DraftRestorationConflict | null>(() => {
    const current = conflict.value
    if (!current)
      return null
    const local = options.drafts.findSnapshot(current.targetKey)
    return local
      ? {
          ...current,
          local,
          canUseLocal: local.draftId === current.remote.draftId || !getBuddyUserContentResourceIds(local.content).length,
        }
      : null
  })
  let restoration: Promise<boolean> | null = null
  let hasCapturedInitialDrafts = false
  const savedSpaces = new Map<string, string | null>()
  const initialDrafts = new Map<string, ChatDraftVersion>()
  let disposed = false
  let requestedVersion = 0
  let confirmedVersion = 0
  let inFlight: Promise<boolean> | null = null
  let debounceTimer: ReturnType<typeof setTimeout> | undefined
  let maxWaitTimer: ReturnType<typeof setTimeout> | undefined

  function restore(navigationReady: Promise<unknown> = Promise.resolve()): Promise<boolean> {
    if (disposed)
      return Promise.resolve(false)
    if (restorationState.value === 'conflict')
      return Promise.resolve(false)
    if (restorationState.value === 'ready')
      return Promise.resolve(true)
    if (restoration)
      return restoration
    if (!hasCapturedInitialDrafts) {
      for (const version of options.drafts.listVersions())
        initialDrafts.set(version.targetKey, version)
      hasCapturedInitialDrafts = true
    }
    restorationState.value = 'restoring'
    restoration = restoreWorkspace(navigationReady).finally(() => restoration = null)
    return restoration
  }

  function isReadOnlyTarget(targetKey: string): boolean {
    const scope = parseDraftScopeKey(targetKey)
    return 'conversationId' in scope && !!options.getConversation(scope.conversationId)?.archivedAt
  }

  const stopReadOnly = watch(() => isReadOnlyTarget(options.drafts.targetKey.value), (readOnly, previous) => {
    if (previous && !readOnly && !disposed) {
      restorationState.value = 'pending'
      void restore()
    }
  })

  async function restoreWorkspace(navigationReady: Promise<unknown>): Promise<boolean> {
    try {
      const targetKey = options.drafts.targetKey.value
      const scope = parseDraftScopeKey(targetKey)
      const [saved] = await Promise.all([
        scope.kind === 'conversation_branch' && !isReadOnlyTarget(targetKey)
          ? options.api.composerDrafts.lookupBranch({ conversationId: scope.conversationId, branchId: scope.branchId })
          : undefined,
        recovery.initialize(),
        navigationReady,
        options.prepareNewDraft?.(),
      ])
      if (saved && buddyComposerDraftScopeKey(saved.scope) !== targetKey)
        throw new Error('DRAFT_SCOPE_MISMATCH')
      if (disposed)
        return false

      for (const recovered of [...recovery.recoveredTargets].filter(target => !isReadOnlyTarget(target)))
        await reconcileRecovered(recovered, recovered === targetKey ? saved : undefined)
      const isWritable = (key: string) => !isReadOnlyTarget(key)
      for (;;) {
        if (disposed)
          return false
        const unopened = options.drafts.findUnopenedTarget(isWritable)
        if (unopened === undefined)
          break
        await ensureDraft(unopened, true, unopened === targetKey ? saved : null)
      }
      await recovery.flush()
      if (disposed)
        return false
      restorationState.value = 'ready'
      if (requestedVersion > confirmedVersion || options.drafts.listSnapshots().some(snapshot => !options.drafts.isPersisted(snapshot)))
        return persist()
      return true
    }
    catch (error) {
      if (!disposed)
        restorationState.value = error instanceof DraftRestorationConflictError ? 'conflict' : 'failed'
      return false
    }
  }

  async function resolveConflict(targetKey: string, choice: DraftRestorationChoice): Promise<boolean> {
    const current = restorationConflict.value
    if (disposed || !current || current.targetKey !== targetKey || (choice === 'local' && !current.canUseLocal) || isReadOnlyTarget(targetKey))
      return false
    try {
      let remote = await readRecoveryDraft(current.local, current.remote.draftId)
      if (disposed || conflict.value?.targetKey !== targetKey || !options.drafts.isUnchanged(current.local))
        return false
      if (!remote || buddyComposerDraftScopeKey(remote.scope) !== targetKey)
        return false
      if (remote.draftId !== current.remote.draftId || remote.revision !== current.remote.revision) {
        conflict.value = { targetKey, remote }
        return false
      }
      if (choice !== 'saved') {
        const local = current.local
        remote = await options.api.composerDrafts.save({
          draftId: remote.draftId,
          expectedRevision: remote.revision,
          content: choice === 'local' ? local.content : createBuddyUserContent(),
          executionConfig: choice === 'local' ? { approvalPolicy: local.approvalPolicy, executionProfile: local.executionProfile } : remote.executionConfig,
          modelSelection: choice === 'local' ? local.modelSelection : remote.modelSelection,
          participants: choice === 'local' ? local.participants : remote.participants,
        }, remote.scope)
        if (disposed || conflict.value?.targetKey !== targetKey)
          return false
        if (!options.drafts.isUnchanged(current.local)) {
          conflict.value = { targetKey, remote }
          return false
        }
      }
      if (!options.drafts.confirmOpen(current.local, remote))
        return false
      options.onDraftRestored?.(targetKey)
      recovery.recoveredTargets.delete(targetKey)
      await recovery.flush()
      const { draftId, editorSessionId, editVersion } = options.drafts.load(targetKey)
      initialDrafts.set(targetKey, { targetKey, draftId, editorSessionId, editVersion })
      conflict.value = null
      restorationState.value = 'pending'
      return restore()
    }
    catch {
      return false
    }
  }

  function persist(): Promise<boolean> {
    if (restorationState.value !== 'ready' || disposed)
      return Promise.resolve(false)
    requestedVersion += 1
    return flush()
  }

  function flushPending(): Promise<boolean> {
    if (options.prepareNewDraft && restoration)
      return restoration.then(saved => saved && persist())
    if (!disposed && options.session.activeConversationId.value && requestedVersion === 0 && !conflict.value
      && restorationState.value !== 'ready') {
      return Promise.resolve(true)
    }
    if (restorationState.value !== 'ready' || disposed)
      return Promise.resolve(false)
    requestedVersion += 1
    return flush()
  }

  function flush(): Promise<boolean> {
    cancelScheduledSave()
    inFlight ??= drain().then((confirmed) => {
      inFlight = null
      return confirmed && confirmedVersion < requestedVersion ? flush() : confirmed
    })
    return inFlight
  }

  async function drain(): Promise<boolean> {
    try {
      while (confirmedVersion < requestedVersion) {
        await recovery.flush()
        await options.beforePersist?.()
        const version = requestedVersion
        for (const snapshot of options.drafts.listSnapshots())
          await persistSnapshot(snapshot)
        await recovery.flush()
        confirmedVersion = version
      }
      return true
    }
    catch (error) {
      if (!(error instanceof DraftRestorationConflictError))
        options.onError(error)
      return false
    }
    finally {
      cancelScheduledSave()
    }
  }

  async function readRecoveryDraft(snapshot: ChatDraftSnapshot, draftId: string) {
    const scope = parseDraftScopeKey(snapshot.targetKey)
    if (scope.kind === 'conversation_branch')
      return options.api.composerDrafts.lookupBranch({ conversationId: scope.conversationId, branchId: scope.branchId })
    if (scope.kind !== 'message_edit' && scope.kind !== 'message_followup')
      return options.api.composerDrafts.get(draftId)
    return options.api.composerDrafts.open({
      scope,
      draftId: crypto.randomUUID(),
      initialContent: createBuddyUserContent(),
      initialExecutionConfig: { approvalPolicy: snapshot.approvalPolicy, executionProfile: snapshot.executionProfile },
      initialModelSelection: snapshot.modelSelection,
    })
  }

  async function reconcileRecovered(targetKey: string, saved?: LocalComposerDraft | null): Promise<void> {
    const snapshot = options.drafts.snapshot(targetKey)
    if (snapshot.revision === null) {
      recovery.recoveredTargets.delete(targetKey)
      return
    }
    const remote = saved === undefined ? await readRecoveryDraft(snapshot, snapshot.draftId) : saved
    if (disposed)
      return
    if (!remote || buddyComposerDraftScopeKey(remote.scope) !== targetKey)
      throw new Error('DRAFT_SCOPE_MISMATCH')
    const replaced = remote.draftId !== snapshot.draftId
    const untouched = snapshot.editVersion === 0 && options.drafts.isPersisted(snapshot)
    const canRestore = replaced
      ? untouched && options.drafts.isUnchanged(snapshot)
      : remote.revision >= snapshot.revision && (untouched || sameDraftValue(remote, snapshot) || (remote.revision === snapshot.revision && createDraftValueFingerprint(remote) === snapshot.confirmedSnapshot))
    if (canRestore) {
      if (!options.drafts.confirmOpen(snapshot, remote, !untouched))
        return
      recovery.recoveredTargets.delete(targetKey)
      return
    }
    conflict.value = { targetKey, remote }
    restorationState.value = 'conflict'
    throw new DraftRestorationConflictError()
  }

  async function ensureDraft(targetKey: string, restoring = false, saved: LocalComposerDraft | null = null): Promise<ChatDraftSnapshot> {
    let snapshot = options.drafts.snapshot(targetKey)
    if (snapshot.revision !== null)
      return snapshot
    const navigation = options.session.generation()
    const parsedScope = parseDraftScopeKey(targetKey)
    const scope = targetKey.startsWith('draft:')
      ? { kind: 'task' as const, draftId: snapshot.draftId, spaceId: options.session.spaceId.value }
      : parsedScope
    const remote = saved ?? await options.api.composerDrafts.open({
      draftId: snapshot.draftId,
      initialContent: snapshot.content,
      initialParticipants: snapshot.participants,
      initialExecutionConfig: {
        approvalPolicy: snapshot.approvalPolicy,
        executionProfile: snapshot.executionProfile,
      },
      initialModelSelection: snapshot.modelSelection ?? options.initialModelSelection?.(targetKey) ?? null,
      scope,
    })
    if (buddyComposerDraftScopeKey(remote.scope) !== targetKey)
      throw new Error('DRAFT_SCOPE_MISMATCH')
    if (remote.scope.kind === 'task') {
      savedSpaces.set(targetKey, remote.scope.spaceId)
      if (restoring && !disposed && options.session.isCurrent(navigation) && options.drafts.targetKey.value === targetKey)
        options.session.hydrate({ activeConversationId: null, activeBranchId: null, spaceId: remote.scope.spaceId })
    }
    if (restoring && disposed)
      return snapshot
    const current = options.drafts.findSnapshot(targetKey)
    if (!current || current.editorSessionId !== snapshot.editorSessionId)
      return current ?? snapshot
    const initial = initialDrafts.get(targetKey)
    const preserveRecoveryEdits = restoring && (initial
      ? !options.drafts.isUnchanged(initial)
      : current.editVersion > 0)
    if ((preserveRecoveryEdits || current.editVersion > 0) && current.draftId !== remote.draftId) {
      conflict.value = { targetKey, remote }
      restorationState.value = 'conflict'
      throw new DraftRestorationConflictError()
    }
    if (options.drafts.confirmOpen(snapshot, remote, preserveRecoveryEdits))
      options.onDraftRestored?.(targetKey)
    snapshot = options.drafts.snapshot(targetKey)
    return snapshot
  }

  async function persistSnapshot(submitted: ChatDraftSnapshot): Promise<void> {
    if (isReadOnlyTarget(submitted.targetKey))
      return
    if (recovery.recoveredTargets.has(submitted.targetKey)) {
      await reconcileRecovered(submitted.targetKey)
      submitted = options.drafts.snapshot(submitted.targetKey)
    }
    let snapshot = submitted.revision === null
      ? await ensureDraft(submitted.targetKey)
      : submitted
    const scope = parseDraftScopeKey(snapshot.targetKey)
    if ('conversationId' in scope) {
      const conversation = options.getConversation(scope.conversationId)
      if (conversation) {
        options.drafts.setPermissionSettings({
          approvalPolicy: conversation.approvalPolicy,
          executionProfile: conversation.executionProfile,
        }, snapshot.targetKey)
        snapshot = options.drafts.snapshot(snapshot.targetKey)
      }
    }
    const taskSpace = scope.kind === 'task' ? options.session.spaceId.value : undefined
    if (options.drafts.isPersisted(snapshot) && (taskSpace === undefined || savedSpaces.get(snapshot.targetKey) === taskSpace))
      return
    const expectedRevision = requireRevision(snapshot.revision)
    try {
      const remote = await options.api.composerDrafts.save({
        spaceId: taskSpace,
        content: snapshot.content,
        participants: snapshot.participants,
        draftId: snapshot.draftId,
        executionConfig: {
          approvalPolicy: snapshot.approvalPolicy,
          executionProfile: snapshot.executionProfile,
        },
        expectedRevision,
        modelSelection: snapshot.modelSelection,
      }, scope.kind === 'task' ? { ...scope, spaceId: taskSpace ?? null } : scope)
      if (remote.scope.kind === 'task')
        savedSpaces.set(snapshot.targetKey, remote.scope.spaceId)
      options.drafts.confirmSave(snapshot, remote)
    }
    catch (error) {
      const remote = await options.api.composerDrafts.get(snapshot.draftId).catch(() => null)
      if (!remote || remote.draftId !== snapshot.draftId || buddyComposerDraftScopeKey(remote.scope) !== snapshot.targetKey || remote.revision <= expectedRevision || (taskSpace !== undefined && (remote.scope.kind !== 'task' || remote.scope.spaceId !== taskSpace)))
        throw error
      if (!sameDraftValue(remote, snapshot)) {
        const current = options.drafts.findSnapshot(snapshot.targetKey)
        if (disposed || current?.editorSessionId !== snapshot.editorSessionId || current.revision !== expectedRevision)
          throw error
        conflict.value = { targetKey: snapshot.targetKey, remote }
        restorationState.value = 'conflict'
        throw new DraftRestorationConflictError()
      }
      if (remote.scope.kind === 'task')
        savedSpaces.set(snapshot.targetKey, remote.scope.spaceId)
      options.drafts.confirmSave(snapshot, remote)
    }
  }

  async function finishSubmission(submission: Pick<AcceptedDraftSubmission, 'sourceKey' | 'receipt'>) {
    const { sourceKey, receipt } = submission
    recovery.recoveredTargets.delete(sourceKey)
    await recovery.flush()
    if (disposed)
      return false
    const blocked = conflict.value
    if (blocked?.targetKey === sourceKey && blocked.remote.draftId === receipt.draftId
      && blocked.remote.revision === receipt.committedRevision) {
      conflict.value = null
      restorationState.value = 'pending'
      return restore()
    }
    return true
  }

  function cancelScheduledSave() {
    clearTimeout(debounceTimer)
    clearTimeout(maxWaitTimer)
    debounceTimer = undefined
    maxWaitTimer = undefined
  }

  function persistIfHydrated() {
    recovery.schedule()
    if (disposed)
      return
    requestedVersion += 1
    if (restorationState.value !== 'ready')
      return
    if (inFlight)
      return
    clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => void flush(), 300)
    maxWaitTimer ??= setTimeout(() => void flush(), 1_500)
  }

  return {
    dispose() {
      disposed = true
      stopRecoveryScope()
      stopReadOnly()
      recovery.schedule()
      cancelScheduledSave()
      if (restorationState.value === 'ready' && confirmedVersion < requestedVersion)
        void flush()
    },
    restore,
    resolveConflict,
    ownsSubmission: recovery.owns,
    deliveryFlushed: recovery.deliveryFlushed,
    finishStored(stored: StoredDraftSubmission) {
      if (!disposed && recovery.finishStored(stored)) {
        options.onDraftRestored?.(stored.submission.destinationKey)
        persistIfHydrated()
      }
    },
    finishSubmission,
    flushLocalChanges: recovery.flush,
    persistLocalChanges: recovery.schedule,
    restorationConflict: readonly(restorationConflict),
    restorationState: readonly(restorationState),
    flushPending,
    persist,
    persistIfHydrated,
  }
}

function requireRevision(revision: number | null): number {
  if (revision === null)
    throw new Error('Composer draft was not opened')
  return revision
}

function sameDraftValue(remote: LocalComposerDraft, snapshot: ChatDraftSnapshot): boolean {
  return createDraftValueFingerprint(remote) === createDraftValueFingerprint({
    content: snapshot.content,
    executionConfig: {
      approvalPolicy: snapshot.approvalPolicy,
      executionProfile: snapshot.executionProfile,
    },
    modelSelection: snapshot.modelSelection,
    participants: snapshot.participants,
  })
}

class DraftRestorationConflictError extends Error {}
