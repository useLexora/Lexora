import type { Ref } from 'vue'
import type { TaskComposer, TaskSession } from '../contracts'
import type { useTaskWorkspacePersistence } from './drafts/useTaskWorkspacePersistence'
import type { useChatExecution } from './runs/useChatExecution'
import { until } from '@vueuse/core'
import { computed, readonly, shallowRef } from 'vue'

interface TaskCloseOptions {
  activeConversation: TaskSession['activeTask']
  isImportingResources: Readonly<Ref<boolean>>
  persistence: Pick<ReturnType<typeof useTaskWorkspacePersistence>, 'flushPending' | 'restorationState'>
}

export function useTaskClose(options: TaskCloseOptions) {
  const { flushPending: flushDrafts, restorationState } = options.persistence
  const isClosing = shallowRef(false)
  const canUseRestoredDraft = computed(() => !options.activeConversation.value?.archivedAt
    && !isClosing.value && restorationState.value === 'ready')

  function cancelClose() {
    isClosing.value = false
  }

  async function prepareClose(
    execution: Pick<ReturnType<typeof useChatExecution>, 'isSending' | 'isWritingBranch'>,
    editor: Pick<TaskComposer, 'isSelectingFiles'>,
  ): Promise<boolean> {
    isClosing.value = true
    await until(() => execution.isSending.value || execution.isWritingBranch.value || editor.isSelectingFiles.value).toBe(false)
    let saved = await flushDrafts()
    if (saved) {
      await until(options.isImportingResources).toBe(false)
      saved = await flushDrafts()
    }
    if (!saved)
      cancelClose()
    return saved
  }

  return { isClosing: readonly(isClosing), canUseRestoredDraft, prepareClose, cancelClose, flushDrafts }
}
