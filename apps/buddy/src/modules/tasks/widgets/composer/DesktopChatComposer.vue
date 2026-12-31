<script setup lang="ts">
import type { BuddyMessageQuote } from '@buddy-shared/conversation/buddyUserContent'
import type { BuddyServiceTier, BuddyThinkingLevel } from '@buddy-shared/conversation/modelSelection'
import type { BuddyPermissionMode } from '@buddy-shared/permissions/permissionMode'
import type { SpeechProvider } from '@buddy-shared/speech/speechApi'
import type { JSONContent } from '@tiptap/core'
import type { DesktopChatComposerProps } from './typing'
import type { ChatComposerSubmitPayload, ChatPromptContextOption } from '@/modules/prompt-input'
import type { WorkbenchMenuSelection } from '@/shared/ui/contributions/workbenchUiContext'
import { getBuddyUserContentActorReferences } from '@buddy-shared/conversation/buddyUserContent'
import { composerMentionShortcutLabel, composerMentionTabSwitchLabel, DEFAULT_COMPOSER_MENTION_BACK_SHORTCUT, DEFAULT_COMPOSER_MENTION_MULTISELECT_SHORTCUT, DEFAULT_COMPOSER_MENTION_NEXT_TAB_SHORTCUT, DEFAULT_COMPOSER_MENTION_PREVIOUS_TAB_SHORTCUT } from '@buddy-shared/shortcuts/composerMentionShortcut'
import { formatKeybinding } from '@buddy-shared/shortcuts/keybinding'
import { EditorContent } from '@tiptap/vue-3'
import { useEventListener } from '@vueuse/core'
import { computed, h, shallowRef, toRef, useTemplateRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { DesktopModelSelector } from '@/modules/models/ui'
import { chatComposerDocumentToUserContent, createChatComposerContentFromText } from '@/modules/prompt-input'
import { DesktopChatComposerFrame, DesktopPermissionModeSelector } from '@/modules/prompt-input/ui'
import { speechErrorKey, useSpeechRecorder } from '@/modules/speech'
import { SpeechRecorderButton, SpeechRecordingToolbar } from '@/modules/speech/ui'
import ChatContextUsage from '@/modules/tasks/widgets/composer/ChatContextUsage.vue'
import DesktopChatComposerInteractionHost from '@/modules/tasks/widgets/composer/DesktopChatComposerInteractionHost.vue'
import { useChatComposer } from '@/modules/tasks/widgets/composer/useChatComposer'
import { ContentWindowDropdown } from '@/platform/desktop/contentWindowOverlays'
import WorkbenchMenu from '@/shared/ui/contributions/WorkbenchMenu.vue'
import WorkbenchSlot from '@/shared/ui/contributions/WorkbenchSlot.vue'
import { useWorkbenchAnchor } from '@/shared/ui/contributions/workbenchUiContext'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import ChatInputMaterialStrip from '../materials/ChatInputMaterialStrip.vue'
import ChatComposerSourceMenu from './ChatComposerSourceMenu.vue'
import ComposerTextPreview from './ComposerTextPreview.vue'
import DesktopComposerSubmitActions from './DesktopComposerSubmitActions.vue'
import DesktopComposerSuggestions from './DesktopComposerSuggestions.vue'
import DesktopComposerToolbar from './DesktopComposerToolbar.vue'
import { useComposerFileTransfer } from './useComposerFileTransfer'

const props = defineProps<DesktopChatComposerProps>()
const emit = defineEmits<{
  attach: []
  retryResource: [resourceId: string]
  dismissInteraction: [id: string]
  send: [payload: ChatComposerSubmitPayload]
  stop: []
  updateContent: [content: string, value: JSONContent]
  updateEffort: [value: BuddyThinkingLevel | null]
  updatePermissionMode: [value: BuddyPermissionMode]
  updateModel: [value: string]
  updateServiceTier: [value: BuddyServiceTier | null]
}>()

defineSlots<{
  decoration?: () => unknown
  leadingContext?: () => unknown
}>()

const deepSearch = defineModel<boolean>('deepSearch', { required: true })
const mentionPlatform = computed(() => props.mentionPlatform ?? 'linux')
const mentionMultiSelectShortcut = computed(() => props.mentionMultiSelectShortcut ?? DEFAULT_COMPOSER_MENTION_MULTISELECT_SHORTCUT)
const mentionShortcutLabel = computed(() => formatKeybinding(mentionMultiSelectShortcut.value, mentionPlatform.value))
const mentionPreviousTabShortcut = computed(() => props.mentionPreviousTabShortcut ?? DEFAULT_COMPOSER_MENTION_PREVIOUS_TAB_SHORTCUT)
const mentionNextTabShortcut = computed(() => props.mentionNextTabShortcut ?? DEFAULT_COMPOSER_MENTION_NEXT_TAB_SHORTCUT)
const mentionTabSwitchLabel = computed(() => composerMentionTabSwitchLabel(mentionPreviousTabShortcut.value, mentionNextTabShortcut.value, mentionPlatform.value))
const mentionBackShortcut = computed(() => props.mentionBackShortcut ?? DEFAULT_COMPOSER_MENTION_BACK_SHORTCUT)
const mentionBackShortcutLabel = computed(() => composerMentionShortcutLabel(mentionBackShortcut.value, mentionPlatform.value))

const { t } = useBuddyI18n(() => props.language)
const resourceStrip = useTemplateRef('resourceStrip')
const inputSurface = useTemplateRef<HTMLElement>('inputSurface')
let insertTranscript: ((text: string) => void) | undefined
const speech = useSpeechRecorder({
  onTranscript: (text) => {
    insertTranscript?.(text)
    insertTranscript = undefined
  },
})
const speechError = computed(() => speech.error.value
  ? t(speechErrorKey(speech.error.value, 'speech.failed'))
  : speech.state.value === 'review' && !speech.text.value.trim() ? t('speech.empty') : '')
const {
  activeSuggestionIndex,
  activeTrigger,
  browserNotice,
  attachFiles,
  canSubmit,
  isLocalCommand,
  isComposing,
  closeSuggestions,
  editor,
  isLoadingContext,
  contextLoadFailed,
  contextOptions,
  visitedDirectories,
  navigateDirectory,
  leaveSessions,
  sessionScope,
  loadContextOptions,
  modelInputIssue,
  mentionActor,
  pasteIssueMessage,
  materials,
  removeMaterial,
  pastedText,
  addQuote,
  selectPanelSource: selectPanelResource,
  selectSuggestion,
  selectedMentions,
  clearMentionSelection,
  toggleMentionSelection,
  confirmMentionSelection,
  mentionTab,
  setMentionTab,
  mentionFilter,
  setMentionFilter,
  isReediting,
  editingResourceId,
  selectionSlow,
  cancelSelection,
  sessionLimitReached,
  referenceMenu,
  referenceEditPending,
  updateReferencePath,
  cancelReferenceEdit,
  handleEditKeydown,
  submit,
  sourceOptions,
  suggestions,
} = useChatComposer({
  browserMentions: toRef(props, 'browserMentions'),
  isLinuxWorkspace: computed(() => Boolean(props.isLinuxWorkspace)),
  pasteTextAsAttachment: toRef(props, 'pasteTextAsAttachment'),
  chineseInputTriggers: toRef(props, 'chineseInputTriggers'),
  mentionMultiSelectShortcut,
  mentionPreviousTabShortcut,
  mentionNextTabShortcut,
  mentionBackShortcut,
  mentionPlatform,
  deepSearch,
  canSend: computed(() => props.canSend && !speech.busy.value),
  composerContent: toRef(props, 'composerContent'),
  draft: toRef(props, 'draft'),
  draftId: toRef(props, 'draftId'),
  editorKey: toRef(props, 'editorKey'),
  resources: toRef(props, 'resources'),
  selectedModel: toRef(props, 'selectedModel'),
  selectedEffort: toRef(props, 'selectedEffort'),
  selectedServiceTier: toRef(props, 'selectedServiceTier'),
  rejectedResourceIds: () => props.rejectedResourceIds,
  isRunning: toRef(props, 'isRunning'),
  isSending: toRef(props, 'isSending'),
  language: toRef(props, 'language'),
  loadContextOptions: (...args) => props.loadContextOptions(...args),
  beginImport: (files, origin) => props.beginImport(files, origin),
  importPastedText: text => props.importPastedText(text),
  restoreHistoryInput: (source, isCurrent) => props.restoreHistoryInput?.(source, isCurrent) ?? Promise.resolve(null),
  readResourceText: id => props.readResourceText(id),
  selectSource: (...args) => props.selectSource(...args),
  selectSources: (...args) => props.selectSources(...args),
  onSend: payload => emit('send', payload),
  onUpdateContent: (content, value) => emit('updateContent', content, value),
  onLocateResource: resourceId => resourceStrip.value?.highlightResource(resourceId),
  onLocateMaterial: material => resourceStrip.value?.highlightMaterial(material),
})

const { captureFileTransfer } = useComposerFileTransfer(props, attachFiles)
const inputDelivery = computed(() => isLocalCommand.value ? undefined : props.inputDelivery)
const queuesSubmission = computed(() => {
  if (isLocalCommand.value)
    return false
  if (inputDelivery.value)
    return inputDelivery.value.mode === 'next'
  return !props.isActorInput && Boolean(props.isRunning || props.hasQueuedMessages)
})
const collaborationCount = computed(() => isLocalCommand.value ? 0 : getBuddyUserContentActorReferences(chatComposerDocumentToUserContent(props.composerContent)).length)
const modelSelectorRef = useTemplateRef<InstanceType<typeof DesktopModelSelector>>('modelSelectorRef')

useWorkbenchAnchor('composer.input', () => inputSurface.value, () => {
  const current = editor.value
  if (!current || current.isDestroyed)
    return null
  const position = current.view.coordsAtPos(current.state.selection.head)
  return new DOMRect(position.left, position.top, position.right - position.left, position.bottom - position.top)
})

defineExpose({
  focus: () => editor.value?.commands.focus(),
  inputElement: computed(() => editor.value?.view.dom ?? null),
  openModelSelector: () => modelSelectorRef.value?.open('model'),
  restoreFocus: () => {
    if (editor.value?.isEditable)
      editor.value.view.focus()
  },
  quote: (quote: BuddyMessageQuote) => addQuote(quote),
  mentionActor,
})

const referenceDropdown = referenceMenu.dropdown(() => [{
  key: 'edit',
  icon: () => h(DesktopIcon, { name: 'edit', size: 15 }),
  label: () => h('span', { class: 'inline-flex items-center gap-6' }, [t('desktop.chat.editReference'), h('kbd', { class: 'text-xs text-muted' }, 'F2')]),
}])
const sourceMenuOpen = shallowRef(false)
const suggestionOptions = computed(() => suggestions.value.map(({ option }) => option))
const chooserVisible = computed(() => !sourceMenuOpen.value && !isComposing.value && Boolean(
  isReediting.value || (activeTrigger.value && (activeTrigger.value.kind === 'mention' || activeTrigger.value.kind === 'skill' || suggestions.value.length || isLoadingContext.value)),
))
const modelInputIssueMessage = computed(() => {
  if (modelInputIssue.value === 'local_file_reference')
    return t('desktop.chat.localReferenceUnavailable')
  if (modelInputIssue.value === 'reference_tools_unsupported')
    return t('desktop.chat.referenceToolsUnsupported')
  if (modelInputIssue.value === 'browser_tools_unsupported')
    return t('desktop.chat.browserToolsRequired')
  if (modelInputIssue.value === 'reasoning_unsupported')
    return t('desktop.chat.modelReasoningUnsupported', { value: props.selectedEffort ?? '' })
  if (modelInputIssue.value === 'service_tier_unsupported')
    return t('desktop.chat.modelServiceTierUnsupported', { value: props.selectedServiceTier ?? '' })
  return ''
})

function startRecording(provider: SpeechProvider) {
  const current = editor.value
  if (!current || !current.isEditable || props.isSending)
    return
  const draftId = props.draftId
  const editorKey = props.editorKey
  const { doc, selection } = current.state
  insertTranscript = (text) => {
    if (editor.value !== current || current.isDestroyed || !current.isEditable || props.isSending || props.draftId !== draftId || props.editorKey !== editorKey)
      return
    const transcript = text.trim()
    if (!transcript)
      return
    const content: JSONContent[] = transcript.split(/\r\n?|\n/).flatMap((line, index) => [
      ...(index ? [{ type: 'hardBreak' }] : []),
      ...(line ? [{ type: 'text', text: line }] : []),
    ])
    if (current.state.doc.eq(doc))
      current.chain().focus().insertContentAt({ from: selection.from, to: selection.to }, content).run()
    else current.chain().focus('end').insertContent(content).run()
  }
  closeSuggestions()
  sourceMenuOpen.value = false
  void speech.start(provider)
}
function cancelRecording() {
  speech.cancel()
  insertTranscript = undefined
  editor.value?.commands.focus()
}
useEventListener('keydown', (event) => {
  if (speech.busy.value && event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    cancelRecording()
  }
}, { capture: true })
watch(() => props.editorKey, () => {
  speech.cancel()
  insertTranscript = undefined
})
watch(() => props.isSending, (sending) => {
  if (sending) {
    speech.cancel()
    insertTranscript = undefined
  }
})
watch(() => props.speechEnabled, (enabled) => {
  if (enabled === false)
    speech.cancel(false)
})

function handleFileDragover(event: DragEvent) {
  if (event.dataTransfer?.types.includes('Files'))
    event.preventDefault()
}

async function selectConversationFile(option: ChatPromptContextOption) {
  if (await selectPanelResource(option))
    sourceMenuOpen.value = false
}
function captureDraft(): WorkbenchMenuSelection {
  const current = editor.value
  if (!current || !current.isEditable || props.isSending || current.isDestroyed)
    return {}
  const draftId = props.draftId
  const editorKey = props.editorKey
  const { doc, selection } = current.state
  return {
    content: current.getText(),
    apply(result) {
      if (editor.value !== current || current.isDestroyed || !current.isEditable || props.isSending || props.draftId !== draftId || props.editorKey !== editorKey || !current.state.doc.eq(doc))
        return
      if (!result || typeof result !== 'object' || Array.isArray(result) || typeof result.insertText !== 'string' || !result.insertText || result.insertText.length > 131072)
        return
      const content = createChatComposerContentFromText(result.insertText).content ?? []
      current.chain().focus().insertContentAt({ from: selection.from, to: selection.to }, content).run()
    },
  }
}
</script>

<template>
  <DesktopChatComposerFrame
    class="desktop-chat-composer-wrap"
    :class="{ 'is-recording': speech.busy.value }"
    single-line-toolbar
    :welcome-layout="welcomeLayout"
    @dragover="handleFileDragover"
    @drop.capture="captureFileTransfer"
    @paste.capture="captureFileTransfer"
  >
    <template #attachments>
      <WorkbenchSlot target="composer.accessory" class="desktop-chat-composer__accessory max-h-[min(240px,30vh)] overflow-auto" />
      <ChatInputMaterialStrip
        ref="resourceStrip"
        class="desktop-chat-composer__materials"
        :class="{ 'is-floating': !inlineMaterials && !hasQueuedMessages }"
        :materials="materials"
        :editing-resource-id="editingResourceId"
        :language="language"
        :disabled="isSending"
        removable
        wheel-to-horizontal
        @remove="removeMaterial"
        @retry="emit('retryResource', $event)"
        @preview-text="pastedText.open"
      />
    </template>

    <template #decoration>
      <slot name="decoration" />
    </template>

    <template #overlay>
      <DesktopChatComposerInteractionHost
        :chooser-visible="chooserVisible"
        :reediting="isReediting"
        :interaction="interaction"
        :selection-slow="selectionSlow"
        :language="language"
        @cancel-selection="cancelSelection"
        @dismiss="emit('dismissInteraction', $event)"
      >
        <template #chooser>
          <DesktopComposerSuggestions
            v-model:active-index="activeSuggestionIndex" :language="language" :trigger="activeTrigger"
            :context-options="contextOptions" :visited-directories="visitedDirectories" :suggestion-options="suggestionOptions" :loading="isLoadingContext"
            :selection-slow="selectionSlow"
            :context-load-failed="contextLoadFailed" :browser-notice="browserNotice" :deep-search="deepSearch" :session-scope="sessionScope" :can-manage-skills="Boolean(manageSkills)"
            :selected-mentions="selectedMentions" :shortcut-label="mentionShortcutLabel" :session-limit-reached="sessionLimitReached"
            :previous-tab-shortcut="mentionPreviousTabShortcut" :next-tab-shortcut="mentionNextTabShortcut" :platform="mentionPlatform" :tab-switch-label="mentionTabSwitchLabel" :back-shortcut-label="mentionBackShortcutLabel"
            :mention-tab="mentionTab" :mention-filter="mentionFilter" :reediting="isReediting" :editing-pending="referenceEditPending"
            @edit-path="updateReferencePath" @edit-keydown="handleEditKeydown" @cancel-edit="cancelReferenceEdit"
            @change-tab="setMentionTab" @change-filter="setMentionFilter"
            @toggle-selection="toggleMentionSelection" @confirm-selection="confirmMentionSelection" @clear-selection="clearMentionSelection"
            @leave-sessions="leaveSessions" @deep-search-change="deepSearch = $event" @navigate="navigateDirectory"
            @select="selectSuggestion" @manage-skills="manageSkills?.()"
          />
        </template>
      </DesktopChatComposerInteractionHost>
    </template>

    <template #editor>
      <div v-if="editor" ref="inputSurface" class="desktop-chat-composer__surface relative" data-theme-surface="layout">
        <EditorContent :editor="editor" />
        <ContentWindowDropdown
          v-if="referenceDropdown.show" v-bind="referenceDropdown" placement="bottom-start" size="small"
          :menu-props="() => ({ role: 'menu' })"
          :node-props="() => ({ 'role': 'menuitem', 'aria-keyshortcuts': 'F2' })"
          @select="referenceMenu.target.value?.()" @clickoutside="referenceMenu.close"
        />
      </div>
      <p v-if="pasteIssueMessage" role="status" class="m-0 py-1 text-xs text-muted">
        {{ pasteIssueMessage }}
      </p>
      <p v-if="modelInputIssue === 'local_file_reference' || modelInputIssue === 'reference_tools_unsupported' || modelInputIssue === 'browser_tools_unsupported'" role="alert" class="m-0 py-1 text-xs text-danger">
        {{ modelInputIssueMessage }}
      </p>
      <p v-if="speechError" role="alert" class="m-0 py-1 text-xs text-danger">
        {{ speechError }}
      </p>
    </template>

    <template #toolbar>
      <SpeechRecordingToolbar v-if="speech.busy.value" :language="language" :state="speech.state.value" :levels="speech.levels.value" :elapsed-ms="speech.elapsedMs.value" @cancel="cancelRecording" @finish="speech.finish" />
      <DesktopComposerToolbar v-else>
        <template #leading>
          <WorkbenchMenu target="composer.actions" :disabled="isSending" :capture="captureDraft" />
          <ChatComposerSourceMenu
            :key="editorKey"
            v-model:show="sourceMenuOpen"
            :disabled="isSelectingFiles || isSending"
            :language="language"
            :loading="isLoadingContext"
            :options="sourceOptions"
            @attach="emit('attach')"
            @query="loadContextOptions"
            @select="selectConversationFile"
            @update:show="show => show && closeSuggestions()"
          />

          <slot name="leadingContext" />

          <div
            class="desktop-chat-composer__permission-mode inline-flex min-w-0 flex-none items-center"
            data-testid="composer-permission-mode"
          >
            <DesktopPermissionModeSelector
              :can-update="canUpdatePermissionSettings"
              :is-updating="isUpdatingPermissionSettings"
              :language="language"
              :permission-mode="permissionMode"
              @update-permission-mode="emit('updatePermissionMode', $event)"
            />
          </div>
        </template>

        <template #actions>
          <div
            class="desktop-chat-composer__context-usage inline-flex min-w-0 flex-none items-center empty:hidden"
            data-testid="composer-context-usage"
          >
            <ChatContextUsage
              :is-running="isRunning"
              :language="language"
              :usage="contextUsage"
            />
          </div>

          <div
            class="desktop-chat-composer__model-selector inline-flex min-w-0 flex-none items-center gap-1"
            data-testid="composer-model-selector"
          >
            <DesktopModelSelector
              ref="modelSelectorRef"
              :busy="Boolean(isUpdatingModel || isLoadingModel)"
              :disabled="Boolean(isSending)"
              :language="language"
              :models="models"
              :providers="providers"
              :placeholder="isLoadingModel ? t('desktop.chat.modelControlLoading') : undefined"
              :selected-effort="selectedEffort"
              :selected-model="selectedModel"
              :selected-model-id="selectedModelId"
              :selected-service-tier="selectedServiceTier"
              @update-effort="emit('updateEffort', $event)"
              @update-model="emit('updateModel', $event)"
              @update-service-tier="emit('updateServiceTier', $event)"
            />
          </div>

          <SpeechRecorderButton :language="language" :disabled="isSending || speechEnabled === false" @start="startRecording" />

          <DesktopComposerSubmitActions
            :language="language"
            :can-submit="canSubmit"
            :queues-submission="queuesSubmission"
            :input-delivery="inputDelivery"
            :is-running="isRunning"
            :is-stopping="isStopping"
            :is-sending="isSending"
            :is-local-command="isLocalCommand"
            :issue-message="pasteIssueMessage ?? modelInputIssueMessage"
            @submit="submit"
            @stop="emit('stop')"
          />
        </template>
      </DesktopComposerToolbar>
    </template>

    <template #footer>
      <WorkbenchSlot target="composer.footer" class="desktop-chat-composer__footer mt-[0.45rem]">
        <p class="desktop-chat-composer__disclaimer m-0 text-[0.68rem] text-muted text-center" role="status" :data-testid="collaborationCount > 1 ? 'composer-collaboration-status' : undefined">
          {{ collaborationCount > 1 ? t('desktop.chat.collaborationStatus', { count: collaborationCount }) : t('desktop.chat.disclaimer') }}
        </p>
      </WorkbenchSlot>
    </template>
  </DesktopChatComposerFrame>
  <ComposerTextPreview
    :preview="pastedText.preview.value"
    :language="language"
    :disabled="isSending"
    @close="pastedText.close"
    @retry="pastedText.retry"
    @restore="pastedText.restore"
  />
</template>

<style scoped lang="scss">
.desktop-chat-composer-wrap {
  position: relative;

  &.is-recording :deep(.desktop-chat-composer) {
    border-color: var(--buddy-accent-solid);
  }
}

.desktop-chat-composer {
  &__materials {
    width: max-content;
    max-width: 100%;

    // Keep queued messages above the composer unobscured.
    &.is-floating {
      position: absolute;
      bottom: 100%;
      left: 0;
      margin-bottom: 0.5rem;
      pointer-events: none;

      // Only cards and scrollbar controls should intercept the conversation.
      :deep(.chat-input-material-card),
      :deep(.n-scrollbar-rail) {
        pointer-events: auto;
      }

      // The highlight tint is translucent; layer it on the solid card surface so the transcript does not show through.
      :deep(.chat-input-material-card.is-highlighted) {
        background:
          linear-gradient(var(--buddy-accent-surface), var(--buddy-accent-surface)),
          var(--buddy-surface-raised);
      }
    }
  }

}
</style>
