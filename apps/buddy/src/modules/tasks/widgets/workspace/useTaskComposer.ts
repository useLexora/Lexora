import type { DesktopChatComposerProps } from '../composer/typing'
import type { TaskComposerHostProps } from './typing'
import type { ChatComposerSubmitPayload } from '@/modules/prompt-input'
import { computed } from 'vue'

export function useTaskComposer(props: Readonly<TaskComposerHostProps>) {
  const bindings = computed<Omit<DesktopChatComposerProps, 'pasteTextAsAttachment' | 'chineseInputTriggers' | 'composerReferenceReedit'>>(() => {
    const composer = props.composer
    const execution = props.execution
    return {
      isActorInput: !execution.editingMessageId.value && execution.isActorInput.value,
      inputDelivery: !execution.editingMessageId.value && execution.inputExecution.value
        ? {
            mode: execution.inputDelivery.value?.mode ?? 'current',
            answering: execution.inputExecution.value.canAnswer,
          }
        : undefined,
      canUpdatePermissionSettings: composer.canUpdatePermissionSettings.value,
      canSend: !props.workspaceUnavailable && execution.canSend.value && !execution.isMutatingBranch.value,
      composerContent: composer.composerContent.value,
      contextUsage: composer.contextUsage.value,
      draft: composer.draft.value,
      draftId: composer.draftId.value,
      editorKey: composer.editorKey.value,
      resources: composer.resources.value,
      isLinuxWorkspace: composer.isLinuxWorkspace.value,
      rejectedResourceIds: composer.rejectedResourceIds,
      beginImport: composer.beginImport,
      importPastedText: composer.importPastedText,
      restoreHistoryInput: composer.restoreHistoryInput,
      readResourceText: composer.readResourceText,
      selectSource: composer.selectSource,
      selectSources: composer.selectSources,
      isRunning: composer.target.value.kind === 'conversation_branch' && Boolean(execution.inputExecution.value || execution.activeRun.value || execution.stoppingRunId.value),
      isStopping: composer.target.value.kind === 'conversation_branch' && Boolean(execution.stoppingRunId.value || execution.inputExecution.value?.stopping),
      isSelectingFiles: composer.isSelectingFiles.value,
      isSending: execution.isSending.value || execution.isMutatingBranch.value,
      isUpdatingPermissionSettings: composer.isUpdatingPermissionSettings.value,
      interaction: composer.interaction.value,
      language: props.language,
      loadContextOptions: composer.listContextOptions,
      models: composer.models.value,
      isLoadingModel: composer.isLoadingModel.value,
      isUpdatingModel: composer.isUpdatingModel.value,
      permissionMode: composer.permissionMode.value,
      providers: composer.providers.value,
      selectedEffort: composer.selectedEffort.value,
      selectedModel: composer.selectedModel.value,
      selectedModelId: composer.selectedModelId.value,
      selectedServiceTier: composer.selectedServiceTier.value,
    }
  })

  async function sendMessage(payload: ChatComposerSubmitPayload): Promise<void> {
    if (props.checkWorkspace && !await props.checkWorkspace())
      return
    const execution = props.execution
    await (execution.editingMessageId.value ? execution.submitEditedMessage(payload) : execution.send(payload))
  }

  return { bindings, sendMessage }
}
