import type { Ref } from 'vue'
import type { UseChatBranchMutationsOptions } from './useChatBranchMutations'
import { computed, onScopeDispose, shallowRef } from 'vue'
import { resolveLocalChatErrorMessage } from '@/shared/lib/localChatError'

type NavigationOptions = Pick<UseChatBranchMutationsOptions, 'composerTarget' | 'isSending' | 'isUpdatingPermissionSettings' | 'language' | 'openBranch' | 'persistWorkspaceState' | 'runtimeSupervisor' | 'session' | 'setErrorMessage'>

export function useChatBranchNavigation(options: NavigationOptions, mutating: Ref<boolean>, refresh: (conversationId: string) => Promise<void>) {
  const { session, composerTarget } = options
  const opening = shallowRef(false)
  let disposed = false
  onScopeDispose(() => {
    disposed = true
  })
  const canNavigateBranches = computed(() => !!session.activeConversationId.value && !!session.activeBranchId.value
    && options.runtimeSupervisor.runtimeState.value.status === 'ready' && !mutating.value && !opening.value
    && !options.isSending.value && !options.isUpdatingPermissionSettings.value && !composerTarget.editing.value)

  async function activateBranch(branchId: string, beside = false, signal?: AbortSignal) {
    const conversationId = session.activeConversationId.value
    const sourceBranchId = session.activeBranchId.value
    if (!conversationId || !sourceBranchId || !canNavigateBranches.value || disposed || signal?.aborted)
      return false
    if (!session.branches.value.some(branch => branch.id === branchId))
      return false
    const generation = session.generation()
    const current = () => !disposed && !signal?.aborted && session.isCurrent(generation, conversationId, sourceBranchId)
    opening.value = true
    mutating.value = true
    options.setErrorMessage(null)
    try {
      if (!await options.persistWorkspaceState() || !current())
        return false
      composerTarget.cancelFollowup()
      if (sourceBranchId === branchId)
        return true
      if (options.openBranch) {
        // Closing the source pane waits for committed mutations, not for navigation itself.
        mutating.value = false
        return await options.openBranch(conversationId, branchId, { sourceBranchId, beside, ...(signal ? { signal } : {}) })
      }
      session.setActiveBranch(branchId)
      await refresh(conversationId)
      return true
    }
    catch (error) {
      if (current())
        options.setErrorMessage(resolveLocalChatErrorMessage(error, options.language.value))
      return false
    }
    finally {
      opening.value = false
      mutating.value = false
    }
  }

  return {
    isNavigating: opening,
    canNavigateBranches,
    activateBranch,
  }
}
