import type { LocalChatApi } from '@buddy-electron/shared/localChatApi'
import type { TaskSession } from '../contracts'
import type { ChatDrafts, TaskModelSelection } from './drafts/typing'
import { linuxWorkspaceOf } from '@buddy-shared/spaces/linuxWorkspace'
import { computed, watch } from 'vue'
import { getChatComposerResourceIds } from '@/modules/prompt-input'
import { resolveChatComposerModelInputIssue } from '../model/composer/chatComposerModelCapability'
import { useComposerResources } from './composer/useComposerResources'

interface TaskInputResourceOptions {
  activeSpace: TaskSession['activeSpace']
  api: LocalChatApi['composerResources']
  drafts: ChatDrafts
  models: Pick<TaskModelSelection, 'selectedModel' | 'currentSelection'>
  onError: (error: unknown) => void
  onLimitExceeded: () => void
  onLocalReferenceRejected: () => void
}

export function useTaskInputResources(options: TaskInputResourceOptions) {
  const { drafts, models, onError } = options
  const isLinuxWorkspace = computed(() => Boolean(linuxWorkspaceOf(options.activeSpace.value)))
  const composerResources = useComposerResources({
    api: options.api,
    isLinuxWorkspace,
    onLocalReferenceRejected: options.onLocalReferenceRejected,
    draftId: drafts.draftId,
    getReferencedIds: drafts.resourceIdsForDraft,
    onError,
    onLimitExceeded: options.onLimitExceeded,
    onRejected: drafts.rejectResources,
  })
  const resourceIds = computed<string[]>((previous) => {
    const ids = getChatComposerResourceIds(drafts.composerContent.value)
    return previous && previous.length === ids.length && ids.every((id, index) => id === previous[index])
      ? previous
      : ids
  })
  watch([drafts.draftId, () => resourceIds.value.join('\0')], ([id, references]) => {
    if (references)
      void composerResources.restore(id).catch(onError)
  }, { immediate: true })

  const isImportingResources = computed(() => composerResources.resources.value.some(entry => entry.resource.state === 'importing'))
  const hasSessionReferences = computed(() => Boolean(drafts.content.value.sessionReferences?.length))
  const composerModelInputIssue = computed(() => resolveChatComposerModelInputIssue({
    isLinuxWorkspace: isLinuxWorkspace.value,
    hasSessionReferences: hasSessionReferences.value,
    model: models.selectedModel.value,
    modelSelection: models.currentSelection(),
    resourceIds: resourceIds.value,
    resources: composerResources.resources.value,
  }))

  return { composerModelInputIssue, composerResources, isImportingResources, isLinuxWorkspace }
}
