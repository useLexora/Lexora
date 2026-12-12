<script setup lang="ts">
import type { WslConnectionError } from '@buddy-shared/spaces/wslWorkspace'
import type { ChatReadingPositions } from '../transcript/chatMessageViewport'
import { PlugDisconnected20Regular } from '@vicons/fluent'
import { NButton } from 'naive-ui'
import { computed, onScopeDispose, shallowRef, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { useFileOpening } from '@/modules/files'
import { DesktopMcpDialog } from '@/modules/settings/ui'
import { provideSpeechScope } from '@/modules/speech'
import { createChatImageResolver } from '@/modules/tasks/state/artifacts/createChatImageResolver'
import { createFileLinkMenu } from '@/modules/tasks/state/artifacts/createFileLinkMenu'
import { provideConversationMcpPanel } from '@/modules/tasks/state/runs/conversationMcpPanel'
import { provideConversationStatusPanel } from '@/modules/tasks/state/runs/conversationStatusPanel'
import { useConversationStatus } from '@/modules/tasks/state/runs/useConversationStatus'
import { useTaskContext } from '@/modules/tasks/taskContext'
import { useProvideArtifactActions } from '@/modules/tasks/widgets/artifacts/artifactActionsContext'
import DesktopTaskSpaceSelector from '@/modules/tasks/widgets/composer/DesktopTaskSpaceSelector.vue'
import { useTaskMenuActions } from '@/modules/tasks/widgets/task-index/useTaskMenuActions'
import { useProvideChatContent } from '@/modules/tasks/widgets/transcript/chatContentContext'
import DesktopChatWorkspace from '@/modules/tasks/widgets/workspace/DesktopChatWorkspace.vue'
import DesktopChatWorkspaceHeader from '@/modules/tasks/widgets/workspace/DesktopChatWorkspaceHeader.vue'
import DesktopConversationStatusPanel from '@/modules/tasks/widgets/workspace/DesktopConversationStatusPanel.vue'
import { ContentWindowPopover } from '@/platform/desktop/contentWindowOverlays'
import { requireDesktopApi } from '@/platform/desktop/desktopApi'
import { desktopRouteLocations } from '@/shared/navigation/desktopRoutes'
import { useDesktopUi } from '@/shared/ui/desktopUiContext'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import DesktopTaskArchiveNotice from '../task-index/DesktopTaskArchiveNotice.vue'
import DesktopTaskEditorFrame from './DesktopTaskEditorFrame.vue'
import DesktopTaskPartners from './DesktopTaskPartners.vue'
import DesktopTaskStatusButton from './DesktopTaskStatusButton.vue'

const props = withDefaults(defineProps<{ readingPositions?: ChatReadingPositions, active?: boolean, viewId?: string }>(), { active: true })
const emit = defineEmits<{ ready: [] }>()
const router = useRouter()
const {
  resources: contextActions,
  clipboard,
  tasks,
  notificationTargetMessageId,
  resultIntent,
  unseenAutomationRuns,
  startTask: navigateDraft,
} = useTaskContext()
const { language } = useDesktopUi()
const artifactActions = useProvideArtifactActions({
  task: () => tasks,
  resources: contextActions,
  revealFile: input => requireDesktopApi().localChat.artifacts.revealFile(input),
  writeClipboardText: text => clipboard.writeText(text),
  language: () => language.value,
})
const { t } = useBuddyI18n(language)
const { workspace } = tasks
const { spaces, ...indexActions } = tasks.index
const { activeSpace, activeTaskId, currentTitle } = tasks.session
const connectionError = shallowRef<WslConnectionError | null>(null)
const checking = shallowRef(false)
const showBinding = shallowRef(false)
let inFlight: Promise<boolean> | undefined
let generation = 0
function checkWorkspace(): Promise<boolean> {
  const space = activeSpace.value
  if (!space?.wsl || !props.active)
    return Promise.resolve(true)
  if (inFlight)
    return inFlight
  const token = generation
  checking.value = true
  const api = requireDesktopApi().app.wsl
  const path = space.primaryDirectory?.root
  const check = api?.supported && path ? api.checkBinding({ expected: { ...space.wsl }, path }) : Promise.resolve<WslConnectionError>('distribution')
  inFlight = check.catch((): WslConnectionError => 'distribution').then((reason) => {
    if (generation !== token)
      return false
    connectionError.value = reason
    return reason === null
  }).finally(() => {
    if (generation === token) {
      checking.value = false
      inFlight = undefined
    }
  })
  return inFlight
}
function refreshBinding() {
  void checkWorkspace()
}
watch([() => activeSpace.value?.id, () => activeSpace.value?.primaryDirectory?.revision, () => props.active], () => {
  generation++
  inFlight = undefined
  checking.value = false
  connectionError.value = null
  showBinding.value = false
  refreshBinding()
}, { immediate: true, flush: 'sync' })
window.addEventListener('focus', refreshBinding)
onScopeDispose(() => {
  generation++
  window.removeEventListener('focus', refreshBinding)
})
const { actions: taskActions, select: selectTaskAction } = useTaskMenuActions({
  task: () => ({
    taskId: activeTaskId.value,
    title: currentTitle.value,
    marks: workspace.marks.items.value,
    markState: activeTaskId.value ? workspace.marks.states.value.get(activeTaskId.value) : undefined,
    marksBusy: workspace.marks.busy.value,
  }),
  language: () => language.value,
  assignMark: workspace.marks.assign,
  clearMarks: workspace.marks.clear,
  setRead: workspace.marks.setRead,
})
const startTask = navigateDraft ?? tasks.session.startTask
const chatSession = workspace.session
const viewMode = defineModel<'chat' | 'canvas'>('viewMode', { required: true })
provideSpeechScope({ active: () => props.active, key: () => [chatSession.activeConversationId.value, chatSession.activeBranchId.value, workspace.composer.editorKey.value, viewMode.value].join(':') })
const statusPanelOpen = shallowRef(false)
const mcpPanelOpen = shallowRef(false)
provideConversationMcpPanel({ open: () => {
  mcpPanelOpen.value = true
} })
const { isLoading: statusLoading, load: loadStatus, loadFailed: statusLoadFailed, status: conversationStatus } = useConversationStatus(
  computed(() => chatSession.activeConversationId.value),
)
provideConversationStatusPanel({
  open: () => {
    statusPanelOpen.value = true
    void loadStatus()
  },
})
const unreadRunsOnBranch = computed(() => {
  const ids = activeTaskId.value && unseenAutomationRuns.value.get(activeTaskId.value)
  return new Set(ids ? workspace.transcript.runs.value.filter(run => ids.has(run.id) && run.branchId === chatSession.activeBranchId.value).map(run => run.id) : [])
})
const taskResultIntent = computed(() => resultIntent.value?.conversationId === activeTaskId.value ? resultIntent.value : null)
watch([notificationTargetMessageId, () => taskResultIntent.value?.location], ([messageId, location]) => {
  if (messageId || (location && location.branchId === chatSession.activeBranchId.value && (!location.viewId || location.viewId === props.viewId)))
    viewMode.value = 'chat'
}, { flush: 'sync', immediate: true })
useProvideChatContent({
  openWebLink: contextActions.openWebLink,
  canPreviewFile: contextActions.canPreviewFile,
  previewFile: contextActions.previewFile,
  fileLinkMenu: createFileLinkMenu({ resources: contextActions, task: () => tasks, artifacts: artifactActions, files: requireDesktopApi().localChat.taskFiles, opening: useFileOpening()!, language: () => language.value, writeClipboardText: clipboard.writeText }),
  createImageResolver: (conversationId, branchId) => createChatImageResolver(conversationId ?? chatSession.activeConversationId.value, requireDesktopApi().localChat.taskFiles.resolve, branchId),
  onLinkError: contextActions.onFileError,
  writeClipboardText: clipboard.writeText,
})
</script>

<template>
  <DesktopTaskEditorFrame v-slot="{ height: paneHeight }">
    <DesktopMcpDialog v-if="mcpPanelOpen" @close="mcpPanelOpen = false" />
    <DesktopChatWorkspaceHeader
      :task-id="activeTaskId"
      :view-mode="viewMode"
      :language="language"
      :title="currentTitle"
      @toggle-canvas="viewMode = viewMode === 'chat' ? 'canvas' : 'chat'"
    >
      <template #title>
        <slot name="title" />
      </template>
      <template #leadingActions>
        <DesktopTaskPartners :workspace="workspace" />
        <ContentWindowPopover
          v-model:show="statusPanelOpen"
          placement="bottom-end"
          trigger="click"
          :show-arrow="false"
          :style="{ padding: 0 }"
          @update:show="show => show && loadStatus()"
        >
          <template #trigger="triggerProps">
            <DesktopTaskStatusButton v-bind="triggerProps" :open="statusPanelOpen" :aria-label="t('desktop.chat.status.title')" />
          </template>
          <DesktopConversationStatusPanel
            :current-model-id="workspace.composer.selectedModelId.value"
            :is-loading="statusLoading"
            :language="language"
            :load-failed="statusLoadFailed"
            :status="conversationStatus"
            @refresh="loadStatus"
          />
        </ContentWindowPopover>
      </template>
      <template #actions>
        <slot name="actions" :options="taskActions" :select="selectTaskAction" :label="t('desktop.tasks.moreActions')" />
      </template>
    </DesktopChatWorkspaceHeader>
    <DesktopTaskArchiveNotice v-if="tasks.session.activeTask.value?.archivedAt" :task="tasks.session.activeTask.value" :actions="tasks.index.archive" :language="language" />
    <DesktopChatWorkspace
      :active="active"
      :pane-height="paneHeight"
      :view-id="viewId"
      :reading-positions="readingPositions"
      :view-mode="viewMode"
      :unseen-run-ids="unreadRunsOnBranch"
      :result-intent="taskResultIntent"
      :reveal-message-id="notificationTargetMessageId"
      :workspace="workspace"
      :workspace-unavailable="!!connectionError || checking"
      :check-workspace="activeSpace?.wsl ? checkWorkspace : undefined"
      @ready="emit('ready')"
      @show-canvas="viewMode = 'canvas'"
      @open-settings="router.push(desktopRouteLocations.settings($event))"
      @open-artifact="contextActions.openArtifact"
      @open-node-artifact="contextActions.openArtifact"
      @open-node-changes="contextActions.openChanges"
      @open-changes="contextActions.openChanges"
    >
      <template v-if="connectionError && activeSpace?.wsl" #connectionNotice>
        <div class="mb-[7px] flex flex-wrap items-center gap-2 rounded-menu border border-solid border-warning-border bg-warning-surface px-[9px] py-[6px] text-[13px] text-warning" role="status">
          <DesktopIcon :component="PlugDisconnected20Regular" :size="16" />
          <span class="min-w-0 flex-1">{{ t(connectionError === 'identity' || connectionError === 'replaced' || connectionError === 'directory' ? `desktop.wsl.error.${connectionError}` : 'desktop.wsl.offline', { name: activeSpace.wsl.distributionName }) }}</span>
          <NButton v-if="connectionError === 'identity' || connectionError === 'replaced'" size="tiny" text :aria-expanded="showBinding" @click="showBinding = !showBinding">
            {{ t('desktop.wsl.binding') }}
          </NButton>
          <NButton class="font-600" type="warning" size="small" text :loading="checking" @click="refreshBinding">
            {{ t('desktop.wsl.reconnect') }}
          </NButton>
          <div v-if="showBinding" class="basis-full text-muted">
            {{ activeSpace.wsl.distributionName }} · {{ activeSpace.wsl.user }} (UID {{ activeSpace.wsl.uid }})<br><code>{{ activeSpace.primaryDirectory?.root }}</code>
          </div>
        </div>
      </template>
      <template v-if="activeTaskId === null || activeSpace?.wsl" #composerLeadingContext>
        <DesktopTaskSpaceSelector
          :active-space="activeSpace"
          :bound="activeTaskId !== null"
          :language="language"
          :spaces="spaces"
          :select-directory="indexActions.selectSpaceDirectory"
          :create-space="indexActions.createSpace"
          :update-space="indexActions.updateSpace"
          @select-space="startTask"
        />
      </template>
    </DesktopChatWorkspace>
  </DesktopTaskEditorFrame>
</template>
