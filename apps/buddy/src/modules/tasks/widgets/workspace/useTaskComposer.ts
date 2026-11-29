import type { DesktopChatComposerProps } from '../composer/typing'
import type { TaskComposerHostProps } from './typing'
import type { ChatComposerSubmitPayload } from '@/modules/prompt-input'
import { computed } from 'vue'

export function useTaskComposer(props: Readonly<TaskComposerHostProps>) {
  const bindings = computed<Omit<DesktopChatComposerProps, 'pasteTextAsAttachment' | 'chineseInputTriggers'>>(() => {
    const composer = props.composer
    const execution = props.execution
    const isFollowup = composer.target.value.kind === 'message_followup'
    return {
      isActorInput: !isFollowup && !execution.editingMessageId.value && execution.isActorInput.value,
      inputDelivery: !isFollowup && !execution.editingMessageId.value && execution.inputExecution.value
        ? {
            mode: execution.inputDelivery.value?.mode ?? 'current',
            answering: execution.inputExecution.value.canAnswer,
          }
        : undefined,
      canUpdatePermissionSettings: composer.canUpdatePermissionSettings.value,
      canSend: execution.canSend.value && !execution.isMutatingBranch.value && props.submissionAllowed !== false,
      composerContent: composer.composerContent.value,
      contextUsage: composer.contextUsage.value,
      draft: composer.draft.value,
      draftId: composer.draftId.value,
      editorKey: composer.editorKey.value,
      resources: composer.resources.value,
      rejectedResourceIds: composer.rejectedResourceIds,
      beginImport: composer.beginImport,
      importPastedText: composer.importPastedText,
      readResourceText: composer.readResourceText,
      selectSource: composer.selectSource,
      isRunning: !isFollowup && Boolean(execution.inputExecution.value || execution.activeRun.value || execution.stoppingRunId.value),
      isStopping: !isFollowup && Boolean(execution.stoppingRunId.value || execution.inputExecution.value?.stopping),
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
    if (props.submissionAllowed === false)
      return
    const execution = props.execution
    await (execution.editingMessageId.value ? execution.submitEditedMessage(payload) : execution.send(payload))
  }

  return { bindings, sendMessage }
}
