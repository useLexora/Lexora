<script setup lang="ts">
import type { ConversationSearchScope } from '../task-index/useTaskHistorySearch'
import type { ChatReadingPositions } from '../transcript/chatMessageViewport'
import { PlugDisconnected20Regular } from '@vicons/fluent'
import { NButton } from 'naive-ui'
import { computed, shallowRef, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { useFileOpening } from '@/modules/files'
import { DesktopMcpDialog } from '@/modules/settings/ui'
import { provideSpeechScope } from '@/modules/speech'
import { createChatImageResolver } from '@/modules/tasks/state/artifacts/createChatImageResolver'
import { createFileLinkMenu } from '@/modules/tasks/state/artifacts/createFileLinkMenu'
import { createWebLinkMenu } from '@/modules/tasks/state/context-panel/createWebLinkMenu'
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
import SshSessionDialog from '@/shared/ui/ssh/SshSessionDialog.vue'
import DesktopTaskArchiveNotice from '../task-index/DesktopTaskArchiveNotice.vue'
import DesktopTaskEditorFrame from './DesktopTaskEditorFrame.vue'
import DesktopTaskPartners from './DesktopTaskPartners.vue'
import DesktopTaskStatusButton from './DesktopTaskStatusButton.vue'
import { useLinuxWorkspaceConnection } from './useLinuxWorkspaceConnection'

const props = withDefaults(defineProps<{ readingPositions?: ChatReadingPositions, active?: boolean, viewId?: string, searchRequest?: { viewId: string } | null }>(), { active: true })
const emit = defineEmits<{ ready: [], closeSearch: [] }>()
const router = useRouter()
const {
  resources: contextActions,
  clipboard,
  tasks,
  notificationTarget,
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
const { connectionError, target, binding, checking, showBinding, checkWorkspace, requestPassword } = useLinuxWorkspaceConnection(() => activeSpace.value, () => props.active)
const connectionMessage = computed(() => {
  const reason = connectionError.value
  if (!reason || !target.value)
    return ''
  if (target.value.kind === 'ssh')
    return t(`desktop.ssh.error.${reason}`)
  return t(reason === 'identity' || reason === 'replaced' || reason === 'directory' ? `desktop.wsl.error.${reason}` : 'desktop.wsl.offline', { name: target.value.name })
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
const archiveScope = computed(() => tasks.session.activeTask.value?.archivedAt ? 'archived' : 'active')
const searchScope = computed<ConversationSearchScope | undefined>(() => {
  const conversationId = chatSession.activeConversationId.value
  const branchId = chatSession.activeBranchId.value
  if (!props.active || viewMode.value !== 'chat' || !conversationId || !branchId)
    return undefined
  return { conversationId, branchId, scope: archiveScope.value }
})
const find = computed(() => props.searchRequest && searchScope.value ? { scope: searchScope.value, search: tasks.index.history.search } : undefined)
watch([searchScope, notificationTarget, taskResultIntent], ([scope, target, intent], [previous]) => {
  if (props.searchRequest && (previous !== scope || target || intent))
    emit('closeSearch')
})
watch([notificationTarget, () => taskResultIntent.value?.location], ([target, location]) => {
  if (target || (location && location.branchId === chatSession.activeBranchId.value && (!location.viewId || location.viewId === props.viewId)))
    viewMode.value = 'chat'
}, { flush: 'sync', immediate: true })
useProvideChatContent({
  openWebLink: (url, mode, source) => {
    void contextActions.openWebLink(url, source, mode)
  },
  canPreviewFile: contextActions.canPreviewFile,
  previewFile: contextActions.previewFile,
  fileLinkMenu: createFileLinkMenu({ resources: contextActions, task: () => tasks, artifacts: artifactActions, files: requireDesktopApi().localChat.taskFiles, opening: useFileOpening()!, language: () => language.value, writeClipboardText: clipboard.writeText }),
  webLinkMenu: createWebLinkMenu({ resources: contextActions, conversationId: () => tasks.session.activeTaskId.value, language: () => language.value, writeClipboardText: clipboard.writeText }),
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
      :reveal-target="notificationTarget"
      :find="find"
      :workspace="workspace"
      :workspace-unavailable="!!connectionError || checking"
      :check-workspace="binding ? checkWorkspace : undefined"
      @close-search="emit('closeSearch')"
      @ready="emit('ready')"
      @show-canvas="viewMode = 'canvas'"
      @open-settings="router.push(desktopRouteLocations.settings($event))"
      @open-artifact="contextActions.openArtifact"
      @open-node-artifact="contextActions.openArtifact"
      @open-node-changes="contextActions.openChanges"
      @open-changes="contextActions.openChanges"
    >
      <template v-if="connectionError && activeSpace && binding && target" #connectionNotice>
        <div class="mb-[7px] flex flex-wrap items-center gap-2 rounded-menu border border-solid border-warning-border bg-warning-surface px-[9px] py-[6px] text-[13px] text-warning" role="status">
          <SshSessionDialog v-if="requestPassword && target" :key="target.id" :language="language" :alias="target.id" :name="target.name" @close="requestPassword = false" @connected="requestPassword = false; checkWorkspace()" />
          <DesktopIcon :component="PlugDisconnected20Regular" :size="16" />
          <span class="min-w-0 flex-1">{{ connectionMessage }}</span>
          <NButton v-if="connectionError === 'identity' || connectionError === 'replaced'" size="tiny" text :aria-expanded="showBinding" @click="showBinding = !showBinding">
            {{ t('desktop.wsl.binding') }}
          </NButton>
          <NButton class="font-600" type="warning" size="small" text :loading="checking" @click="checkWorkspace">
            {{ t('desktop.wsl.reconnect') }}
          </NButton>
          <div v-if="showBinding" class="basis-full break-all text-muted">
            {{ target.name }} · {{ binding.user }} (UID {{ binding.uid }})<br><code>{{ activeSpace.primaryDirectory?.root }}</code>
          </div>
        </div>
      </template>
      <template v-if="activeTaskId === null" #composerLeadingContext>
        <DesktopTaskSpaceSelector
          :active-space="activeSpace"
          :language="language"
          :spaces="spaces"
          :select-directory="indexActions.selectSpaceDirectory"
          :create-space="indexActions.createSpace"
          @select-space="startTask"
        />
      </template>
    </DesktopChatWorkspace>
  </DesktopTaskEditorFrame>
</template>
