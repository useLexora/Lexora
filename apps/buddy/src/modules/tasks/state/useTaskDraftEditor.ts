import type { Ref } from 'vue'
import type { TaskComposer } from '../contracts'
import type { ComposerResourcesState } from './composer/typing'
import type { ChatDrafts, DraftRestorationState } from './drafts/typing'
import type { useTaskLifecycle } from './useTaskLifecycle'
import { hasBuddyUserContent } from '@buddy-shared/conversation/buddyUserContent'
import { computed, readonly, shallowRef } from 'vue'

interface TaskDraftEditorOptions {
  drafts: ChatDrafts
  draftScopeKey: Readonly<Ref<string>>
  resources: ComposerResourcesState
  lifecycle: Pick<ReturnType<typeof useTaskLifecycle>, 'initialLoad' | 'hasCompletedInitialLoad'>
  restorationState: Readonly<Ref<DraftRestorationState>>
  freshDraft: Readonly<Ref<boolean>>
  isClosing: Readonly<Ref<boolean>>
  onError: (error: unknown) => void
}

export function useTaskDraftEditor(options: TaskDraftEditorOptions) {
  const { drafts, resources, lifecycle, isClosing } = options
  const isSelectingFiles = shallowRef(false)
  const canImport = () => !isClosing.value && lifecycle.hasCompletedInitialLoad.value

  async function selectAttachments() {
    if (isClosing.value)
      return
    const source = drafts.load(options.draftScopeKey.value)
    await lifecycle.initialLoad
    if (drafts.draftId.value !== source.draftId || !drafts.isEditorSessionCurrent(source))
      return
    isSelectingFiles.value = true
    try {
      const resourceIds = await resources.selectFiles(source.draftId)
      if (resourceIds.length)
        drafts.appendResourcePanel(source.draftId, resourceIds, source.editorSessionId)
    }
    catch (error) {
      options.onError(error)
    }
    finally {
      isSelectingFiles.value = false
    }
  }

  return {
    content: computed(() => structuredClone(drafts.content.value)),
    hasUnsentContent: computed(() => hasBuddyUserContent(drafts.content.value) || resources.resources.value.length > 0),
    composerContent: drafts.composerContent,
    draft: readonly(drafts.draft),
    draftId: readonly(drafts.draftId),
    editorKey: readonly(drafts.editorKey),
    resources: resources.resources,
    rejectedResourceIds: resources.rejectedIds,
    isSelectingFiles: readonly(isSelectingFiles),
    selectAttachments,
    beginImport: (files, origin) => canImport() ? resources.begin(files, origin) : [],
    importPastedText: text => canImport() ? resources.importText(text) : Promise.resolve(null),
    importFileSnapshot: file => canImport() ? resources.importFileSnapshot(file) : Promise.resolve(null),
    readResourceText: resources.readText,
    selectSource: resources.selectSource,
    selectSources: resources.selectSources,
    retryResource: resources.retry,
    updateComposerContent(text, content) {
      const state = options.restorationState.value
      if (!isClosing.value && (state === 'ready' || (options.freshDraft.value && state === 'restoring')))
        drafts.updateComposerContent(text, content)
    },
  } satisfies Partial<TaskComposer>
}
