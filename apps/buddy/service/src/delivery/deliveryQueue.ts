import type { DatabaseSync } from 'node:sqlite'
import type { DeliveryRecord } from '../../../shared/delivery/deliveryApi'
import type { ApplicationDiagnosticReporter } from '../../../shared/diagnostics/applicationDiagnostic'
import type { MessageChannelPort, MessageSendReceipt, MessageTargetRef } from '../../../shared/messageChannels/messageChannelApi'
import type { DeliveryRepository } from '../storage/deliveryRepository'
import { setImmediate as yieldToHost } from 'node:timers/promises'
import { messageChannelTextSchema } from '../../../shared/extensions/extensionMessageChannels'
import { readDeliveryResult } from './readDeliveryResult'

type ActiveDelivery = NonNullable<ReturnType<DeliveryRepository['claim']>>

export async function resolveExact(port: MessageChannelPort, targets: MessageTargetRef[], signal: AbortSignal) {
  try {
    const resolved = await port.resolveTargets({ targets }, signal)
    return targets.length === resolved.length && targets.every(ref => resolved.some(target => target.targetId === ref.targetId && target.bindingId === ref.bindingId))
      ? 'ready'
      : 'blocked'
  }
  catch { return 'unavailable' }
}

export function createDeliveryQueue(options: {
  database: DatabaseSync
  messageChannels: MessageChannelPort
  repository: DeliveryRepository
  changed: () => void
  refreshCapture: () => void
  report: ApplicationDiagnosticReporter
}) {
  const { database, messageChannels, repository, changed, refreshCapture, report } = options
  const lifetime = new AbortController()
  const active = new Map<DeliveryRecord, { controller: AbortController, claimed: boolean }>()
  let resumed = false
  let dirty = false
  let scheduled: NodeJS.Immediate | undefined
  let pending: Promise<void> | undefined
  let unsubscribe: (() => void) | undefined
  let timer: NodeJS.Timeout | undefined
  let retries = 0

  function revalidate(conversationId?: string) {
    let cancelled = false
    for (const [item, attempt] of active) {
      if (conversationId && item.conversationId !== conversationId)
        continue
      if (!attempt.controller.signal.aborted && !repository.authorized(item)) {
        attempt.controller.abort()
        // Once claimed, only the host knows whether cancellation beat submission.
        // Preserve its receipt (including unknown) instead of inventing a cancellation.
        if (!attempt.claimed && repository.cancel(item))
          cancelled = true
      }
    }
    if (cancelled)
      changed()
  }

  function wake() {
    if (!resumed || lifetime.signal.aborted)
      return
    revalidate()
    dirty = true
    if (scheduled || pending)
      return
    scheduled = setImmediate(() => {
      scheduled = undefined
      dirty = false
      pending = drain().catch(() => {
        report({ event: 'delivery.queue_failed', level: 'error' })
      }).finally(() => {
        pending = undefined
        if (dirty)
          wake()
        else if (!lifetime.signal.aborted)
          refreshCapture()
      })
    })
  }

  function resetBackoff() {
    clearTimeout(timer)
    timer = undefined
    retries = 0
  }

  async function drain() {
    refreshCapture()
    let cursor: DeliveryRecord | undefined
    let deferred = false
    let recordsChanged = false
    while (!lifetime.signal.aborted) {
      const batch = repository.queued(cursor)
      if (!batch.length)
        break
      unsubscribe ??= messageChannels.subscribeChanged(() => {
        resetBackoff()
        wake()
      })
      // Keyset traversal leaves unresolved jobs durable without starving other
      // bindings. Only preflight failures can be retried automatically.
      cursor = batch.at(-1)
      for (const result of await Promise.allSettled(batch.map(dispatch))) {
        if (result.status === 'rejected') {
          report({ event: 'delivery.queue_failed', level: 'error' })
        }
        else if (result.value === 'unavailable') {
          deferred = true
          recordsChanged ||= retries === 0
        }
        else if (result.value === 'changed') {
          recordsChanged = true
        }
      }
      await yieldToHost()
    }
    if (recordsChanged)
      changed()
    if (!deferred || lifetime.signal.aborted) {
      resetBackoff()
      unsubscribe?.()
      unsubscribe = undefined
      return
    }
    const delay = [250, 1000, 4000][retries]
    if (delay && !timer) {
      retries++
      timer = setTimeout(() => {
        timer = undefined
        wake()
      }, delay)
      timer.unref()
    }
  }

  async function dispatch(item: DeliveryRecord) {
    if (!repository.authorized(item))
      return repository.cancel(item) ? 'changed' : undefined
    const attempt = { controller: new AbortController(), claimed: false }
    active.set(item, attempt)
    try {
      const signal = AbortSignal.any([attempt.controller.signal, lifetime.signal])
      const resolution = await resolveExact(messageChannels, [item.target], signal)
      if (signal.aborted)
        return
      if (resolution === 'unavailable')
        return resolution
      // No await between the transactional permission recheck and calling send.
      const job = repository.claim(item)
      if (job) {
        attempt.claimed = true
        const receipt = resolution === 'ready'
          ? await deliver(database, messageChannels, job, signal)
          : { status: 'blocked' as const, code: 'TARGET_UNAVAILABLE' }
        repository.finish(job.item, receipt)
      }
      return 'changed'
    }
    finally { active.delete(item) }
  }

  return {
    signal: lifetime.signal,
    hasActive: () => active.size !== 0,
    visibilityChanged(conversationId: string) {
      revalidate(conversationId)
      // Cancel the next batches too, before restoring the task or switching back
      // could make unclaimed work look eligible again.
      if (repository.cancelHidden(conversationId)) {
        changed()
        wake()
      }
    },
    wake,
    resume() {
      if (resumed)
        return
      repository.recover()
      resumed = true
      if (repository.hasQueued())
        wake()
    },
    async dispose() {
      lifetime.abort()
      resetBackoff()
      if (scheduled)
        clearImmediate(scheduled)
      await pending
      unsubscribe?.()
    },
  }
}

function statusText({ item, runError, occurrenceStatus }: ActiveDelivery): string {
  if (item.trigger === 'approval')
    return '有一项操作等待审批。'
  if (item.trigger === 'completed')
    return item.scope === 'automation' ? '自动化任务已完成。' : '任务已完成。'
  if (item.scope !== 'automation')
    return '任务执行失败。'
  if (runError === 'AUTOMATION_APPROVAL_EXPIRED')
    return '自动化任务审批已超时。'
  if (runError === 'AUTOMATION_RUN_TIMEOUT')
    return '自动化任务已超时。'
  if (!item.occurrenceId)
    return '自动化任务已阻止。'
  if (occurrenceStatus === 'expired')
    return '自动化任务已过期。'
  return occurrenceStatus === 'skipped' ? '自动化任务已跳过。' : '自动化任务执行失败。'
}

async function deliver(db: DatabaseSync, port: MessageChannelPort, job: ActiveDelivery, signal: AbortSignal): Promise<MessageSendReceipt> {
  const { item } = job
  let text: string | null = statusText(job)
  if (item.trigger === 'completed' && item.scope !== 'global' && item.content !== 'status') {
    try {
      text = item.runId ? readDeliveryResult(db, item.runId, item.content) : null
    }
    catch {
      text = null
    }
    if (!text?.trim())
      return { status: 'failed', code: 'RESULT_UNAVAILABLE' }
    if (!messageChannelTextSchema.safeParse(text).success)
      return { status: 'failed', code: 'RESULT_TOO_LONG' }
  }
  try {
    return await port.send({ deliveryId: item.deliveryId, attempt: item.attempt, createdAt: item.createdAt, target: item.target, title: '', text }, signal)
  }
  catch { return { status: 'unknown', code: 'DELIVERY_UNKNOWN' } }
}
