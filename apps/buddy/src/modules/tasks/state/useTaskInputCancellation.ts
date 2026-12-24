import type { LocalChatApi } from '@buddy-electron/shared/localChatApi'
import type { Ref } from 'vue'
import type { ActorInputTarget } from './composer/useActorInputTarget'
import type { useChatExecution } from './runs/useChatExecution'
import { computed, shallowRef } from 'vue'

interface TaskInputCancellationOptions {
  actorInput: Pick<ActorInputTarget, 'execution' | 'target'>
  api: Pick<LocalChatApi['executions'], 'cancel'>
  draftScopeKey: Readonly<Ref<string>>
  execution: Pick<ReturnType<typeof useChatExecution>, 'cancelActiveRun' | 'composerTarget' | 'stoppingRunId'>
  isClosing: Readonly<Ref<boolean>>
  onError: (error: unknown) => void
}

export function useTaskInputCancellation(options: TaskInputCancellationOptions) {
  const { actorInput, draftScopeKey, execution } = options
  const pending = shallowRef<{ runId: string, scopeKey: string } | null>(null)
  const stoppingRunId = computed(() => pending.value?.scopeKey === draftScopeKey.value
    && pending.value.runId === actorInput.target.value?.runId
    ? pending.value.runId
    : execution.stoppingRunId.value)

  async function cancelActiveRun() {
    if (execution.composerTarget.followup.value)
      return
    const record = actorInput.execution.value
    const target = actorInput.target.value
    if (!target || record?.kind !== 'actor_child') {
      await execution.cancelActiveRun()
      return
    }
    if (!record.canCancel || pending.value)
      return
    const scopeKey = draftScopeKey.value
    pending.value = { runId: target.runId, scopeKey }
    try {
      await options.api.cancel(target)
    }
    catch (error) {
      if (!options.isClosing.value && draftScopeKey.value === scopeKey)
        options.onError(error)
    }
    finally {
      pending.value = null
    }
  }

  return { cancelActiveRun, stoppingRunId }
}
