import type { LocalChatApi } from '@buddy-electron/shared/localChatApi'
import type { Ref } from 'vue'
import type { DesktopWorkbench } from '../workbench/desktopWorkbenchContext'
import type { LegacySubmission, TaskCapability } from '@/modules/tasks'
import { sameDraftRecoveryOwner } from '@buddy-shared/conversation/draftRecovery'
import { isDraftSubmissionMethod } from '@buddy-shared/runtime/productRecovery'
import { computed, onScopeDispose, shallowRef, watch } from 'vue'
import { acceptedDraftSubmission, settleStoredSubmission } from '@/modules/tasks'
import { taskResource } from '../workbench/taskResource'

export function useDesktopSubmissionRecovery(options: {
  api: {
    draftRecovery?: LocalChatApi['draftRecovery']
    runtime: Pick<LocalChatApi['runtime'], 'listRecovery' | 'acknowledgeRecovery'>
    notifications: Pick<LocalChatApi['notifications'], 'onChanged'>
  }
  ready: Readonly<Ref<boolean>>
  workbench: Pick<DesktopWorkbench, 'pool' | 'controller' | 'focusedTask' | 'persistence'>
  adoptDraft: (draftId: string, conversationId: string) => void
  openTask: (conversationId: string, branchId: string, signal: AbortSignal) => Promise<boolean>
  refreshIndex: () => Promise<unknown>
}) {
  const { api, ready, workbench } = options
  const tasks = shallowRef(new Set<TaskCapability>())
  let legacy: readonly LegacySubmission[] = []
  function publishLegacy(items: readonly LegacySubmission[]) {
    if (!legacy.length && !items.length)
      return
    legacy = items
    for (const task of tasks.value)
      task.submissionRecovery.setLegacy(items)
  }
  function updateTasks() {
    const loaded = new Set<TaskCapability>()
    for (const view of Object.values(workbench.controller.layout.views)) {
      const task = workbench.pool.peek(view.resource)
      if (task) {
        if (!tasks.value.has(task))
          task.submissionRecovery.setLegacy(legacy)
        loaded.add(task)
      }
    }
    tasks.value = loaded
  }
  const pending = computed(() => [...tasks.value].map(task => task.submissionRecovery.pendingId.value).filter(Boolean).join(':'))
  let generation = 0
  let requested = false
  let running = false
  let stopped = false
  let retry: ReturnType<typeof setTimeout> | undefined

  async function reconcile(current: () => boolean) {
    const waiting = [...tasks.value].map(task => [task, task.submissionRecovery.pendingId.value] as const)
    const items = await api.runtime.listRecovery()
    if (!current())
      return false
    updateTasks()
    publishLegacy(items.flatMap((item) => {
      if (item.state !== 'accepted' || item.draftReceipt || !isDraftSubmissionMethod(item.method))
        return []
      const target = item.acceptedTarget
      return [{ item, openTask: target && ((signal: AbortSignal) => options.openTask(target.conversationId, target.branchId, signal)) }]
    }))
    let retryNeeded = false
    let applied = false
    for (const item of items) {
      if (!current())
        return false
      const submission = acceptedDraftSubmission(item)
      if (!submission || !api.draftRecovery)
        continue
      const { target, scope, receipt } = submission
      const destination = taskResource(target.conversationId, target.branchId)
      const views = () => Object.values(workbench.controller.layout.views)
      const draftView = () => views().find(view => view.resource.scheme === 'draft' && view.resource.id === receipt.draftId)
      const targetView = () => views().find(view => view.resource.scheme === 'task' && view.resource.id === target.conversationId && view.resource.data.branchId === target.branchId)
      try {
        // A task draft can move to another Space. Journal keys do not encode that
        // change: leave its content and pane alone, even if the text still matches.
        const view = scope.kind === 'task' ? draftView() : undefined
        if (scope.kind === 'task' && view && view.resource.data.spaceId !== scope.spaceId) {
          const { owner } = await api.draftRecovery.load(submission.sourceKey)
          if (current() && owner && sameDraftRecoveryOwner(owner, submission.owner)) {
            await api.runtime.acknowledgeRecovery(item.id)
            applied = true
          }
          continue
        }
        let complete = true
        for (const task of tasks.value) {
          if (!current())
            return false
          const canFollow = () => !targetView() && !workbench.pool.peek(destination) && (scope.kind === 'task' || workbench.focusedTask.value === task)
          if (!await task.submissionRecovery.apply(submission, canFollow, current))
            complete = false
        }
        const stored = complete && current() && await settleStoredSubmission(api.draftRecovery, submission, current)
        if (!stored) {
          retryNeeded = true
          continue
        }
        for (const task of tasks.value) {
          task.submissionRecovery.finishStored(stored)
          task.submissionRecovery.settle(item.id, true)
        }
        // Only replace a surviving, already committed new-task pane. Never reveal a
        // history branch, reopen a closed pane, or move focus in the background.
        if (scope.kind === 'task') {
          const source = draftView()
          if (view)
            options.adoptDraft(receipt.draftId, target.conversationId)
          if (source && source.resource.data.spaceId === scope.spaceId) {
            const existing = targetView()
            if (existing)
              workbench.controller.updateView(source.id, { resource: destination, title: existing.title })
            else
              workbench.controller.adoptMainResource(source.id, destination, source.title)
          }
          await workbench.persistence.flush()
        }
        if (current()) {
          applied = true
          await api.runtime.acknowledgeRecovery(item.id)
        }
      }
      catch {
        // The receipt remains durable. A retry must re-read the editor revision.
        retryNeeded = true
      }
    }
    if (current()) {
      for (const [task, id] of waiting) {
        if (!id)
          continue
        const item = items.find(item => item.id === id)
        if (!item || item.state === 'not_accepted' || item.state === 'rejected' || item.state === 'trust_changed')
          task.submissionRecovery.settle(id, item?.state === 'not_accepted' || item?.state === 'rejected')
      }
      if (applied)
        void options.refreshIndex().catch(() => {})
    }
    return retryNeeded
  }

  async function request(allowRetry = true) {
    if (stopped || !ready.value)
      return
    requested = true
    if (running)
      return
    running = true
    clearTimeout(retry)
    try {
      while (requested) {
        if (stopped || !ready.value)
          return
        requested = false
        const version = generation
        const current = () => !stopped && ready.value && version === generation
        const retryNeeded = await reconcile(current).catch(() => true)
        if (current() && retryNeeded && allowRetry && !requested)
          retry = setTimeout(() => void request(false), 1000)
      }
    }
    finally {
      running = false
    }
  }

  onScopeDispose(workbench.pool.onDidChange(updateTasks).dispose)
  watch(workbench.focusedTask, updateTasks)
  onScopeDispose(api.notifications.onChanged((event) => {
    if (event.recoveryChanged)
      void request()
  }))
  watch(pending, (id) => {
    if (id)
      void request()
  })
  watch(ready, (available) => {
    generation++
    clearTimeout(retry)
    if (!available)
      publishLegacy([])
    if (available) {
      updateTasks()
      void request()
    }
  }, { immediate: true, flush: 'sync' })
  onScopeDispose(() => {
    stopped = true
    clearTimeout(retry)
    tasks.value.clear()
  })
}
