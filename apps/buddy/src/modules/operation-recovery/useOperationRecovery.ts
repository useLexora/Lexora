import type { ProductRecoveryAction, ProductRecoveryEditTarget, ProductRecoveryItem } from '@buddy-shared/runtime/productRecovery'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import type { RegisterNotificationAction } from '@/modules/notifications'
import type { DesktopNotification } from '@/modules/notifications/contracts'
import type { TaskChatWorkspace, TaskDraftRestoration } from '@/modules/tasks'
import { describeProductRecovery } from '@buddy-shared/runtime/productRecovery'
import { computed, nextTick, onScopeDispose, shallowRef, watch } from 'vue'
import { translateBuddy } from '@/i18n/buddyI18n'
import { matchesDraftRecovery } from '@/modules/tasks'
import { requireDesktopApi } from '@/platform/desktop/desktopApi'
import { resolveLocalChatErrorMessage } from '@/shared/lib/localChatError'

export interface OperationRecoveryProps {
  language: BuddyLocale
  registerAction: RegisterNotificationAction
  notifications: readonly DesktopNotification[]
  workspace: Pick<TaskChatWorkspace, 'restoration' | 'session'> | null
  openDraft: (id: string, signal: AbortSignal) => Promise<boolean>
  openEdit: (target: ProductRecoveryEditTarget, signal: AbortSignal) => Promise<boolean>
  openTask: (id: string, branchId: string, signal: AbortSignal) => Promise<boolean>
}

export function useOperationRecovery(props: OperationRecoveryProps) {
  const runtime = requireDesktopApi().localChat.runtime
  const selectedId = shallowRef<string | null>(null)
  const item = shallowRef<ProductRecoveryItem>()
  const description = computed(() => item.value && describeProductRecovery(item.value))
  const loading = shallowRef(false)
  const busy = shallowRef(false)
  const reviewing = shallowRef(false)
  const loadError = shallowRef('')
  const actionError = shallowRef('')
  const notificationRevision = computed(() => props.notifications.find(entry => entry.kind === 'operation.recovery' && entry.action.recoveryId === selectedId.value)?.revision)
  const match = computed(() => {
    const workspace = props.workspace
    const source = description.value?.conflictAction?.target
    const conflict = workspace?.restoration.conflict.value
    return item.value && conflict && source && workspace?.session.activeConversationId.value === source.conversationId
      && workspace.session.activeBranchId.value === source.branchId && matchesDraftRecovery(item.value, conflict, source)
      ? conflict
      : null
  })
  let request: AbortController | undefined
  let acknowledging: string | undefined

  function close() {
    request?.abort()
    request = undefined
    acknowledging = undefined
    selectedId.value = null
    item.value = undefined
    reviewing.value = false
    loading.value = false
    busy.value = false
    actionError.value = ''
  }
  watch(notificationRevision, (current, previous) => {
    if (selectedId.value && item.value && current !== item.value.state && (current || (previous && acknowledging !== item.value.id)))
      void review(selectedId.value, false)
  })
  watch(match, (current) => {
    if (!current)
      reviewing.value = false
  })

  async function review(id: string, navigate = true) {
    close()
    const { signal } = request = new AbortController()
    selectedId.value = id
    loadError.value = ''
    loading.value = true
    try {
      const [result] = await runtime.listRecovery(id)
      if (signal.aborted)
        return
      item.value = result
      if (result) {
        selectedId.value = result.id
        const action = description.value?.conflictAction
        if (navigate && action)
          await perform(action)
      }
    }
    catch (error) {
      if (!signal.aborted)
        loadError.value = resolveLocalChatErrorMessage(error, props.language)
    }
    finally {
      if (!signal.aborted)
        loading.value = false
    }
  }
  onScopeDispose(props.registerAction('review-operation', action => review(action.recoveryId)))
  onScopeDispose(close)

  const resolveConflict: TaskDraftRestoration['resolveConflict'] = async (key, choice) => {
    const source = item.value
    const restoration = props.workspace?.restoration
    const signal = request?.signal
    if (!signal || !source || !restoration || match.value?.targetKey !== key || busy.value)
      return false
    busy.value = true
    acknowledging = source.id
    try {
      const resolved = await restoration.resolveConflict(key, choice, source)
      if (resolved && !signal.aborted)
        close()
      return resolved
    }
    finally {
      if (!signal.aborted) {
        busy.value = false
        acknowledging = undefined
      }
    }
  }

  async function open(action: Exclude<ProductRecoveryAction, { kind: 'acknowledge' }>, id: string, signal: AbortSignal) {
    switch (action.kind) {
      case 'openEdit': return props.openEdit(action.target, signal)
      case 'openTask': return props.openTask(action.target.conversationId, action.target.branchId, signal)
      case 'restore': {
        const draftId = await runtime.restoreRecovery(id)
        return !signal.aborted && props.openDraft(draftId, signal)
      }
    }
  }

  async function perform(action: ProductRecoveryAction) {
    const source = item.value
    const view = description.value
    const signal = request?.signal
    if (!source || !signal || busy.value || !view?.actions.includes(action))
      return
    busy.value = true
    actionError.value = ''
    try {
      if (action.kind !== 'acknowledge') {
        const opened = await open(action, source.id, signal)
        if (signal.aborted)
          return
        if (!opened) {
          actionError.value = translateBuddy(props.language, 'desktop.recovery.openFailed')
          return
        }
        if (action.kind !== 'restore') {
          await nextTick()
          if (signal.aborted)
            return
          if (match.value)
            reviewing.value = true
          else if (!view.keepOpenAfterNavigation)
            close()
          return
        }
      }
      acknowledging = source.id
      await runtime.acknowledgeRecovery(source.id)
      if (!signal.aborted)
        close()
    }
    catch (error) {
      if (!signal.aborted)
        actionError.value = resolveLocalChatErrorMessage(error, props.language)
    }
    finally {
      if (!signal.aborted) {
        busy.value = false
        acknowledging = undefined
      }
    }
  }
  return {
    selectedId,
    item,
    description,
    loading,
    busy,
    loadError,
    actionError,
    match,
    reviewing,
    perform,
    resolveConflict,
    close,
    refresh: () => selectedId.value && review(selectedId.value, false),
  }
}
