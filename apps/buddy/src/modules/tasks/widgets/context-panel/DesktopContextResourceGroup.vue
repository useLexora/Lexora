<script setup lang="ts">
import type { ContentWindowPlacement, DesktopBrowserApi } from '@buddy-electron/shared/desktopApi'
import type { ContextResourceViews } from './useContextResourceViews'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import type { TaskChatWorkspace } from '@/modules/tasks/contracts'
import type { ContextPanelGroupTarget, ContextPanelTab, TaskContextTab } from '@/modules/tasks/model/context-panel/taskContextPanel'
import type { TaskResourcePanel } from '@/modules/tasks/state/context-panel/useTaskResourcePanel'
import type { RuntimeGate } from '@/modules/tasks/state/context-panel/useWorkspaceRuntimeGate'
import type { LiveDetachHandle } from '@/platform/desktop/chromeTabDrag'
import { useMessage } from 'naive-ui'
import { computed, defineAsyncComponent, onScopeDispose, shallowRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { repositoryTarget } from '@/modules/tasks/state/context-panel/useWorkspaceRuntimeGate'
import { useTaskEnvironment } from '@/modules/tasks/taskContext'
import { ContentWindowTooltip } from '@/platform/desktop/contentWindowOverlays'
import { contentWindows } from '@/platform/desktop/contentWindows'
import { useWorkbenchLaunchers } from '@/workbench/browser/useWorkbenchLaunchers'
import { useWorkbench } from '@/workbench/browser/workbenchContext'
import WorkbenchLauncherIcon from '@/workbench/browser/WorkbenchLauncherIcon.vue'
import WorkbenchResourcePanelActions from '@/workbench/browser/WorkbenchResourcePanelActions.vue'
import DesktopArtifactContextSurface from './DesktopArtifactContextSurface.vue'
import DesktopBrowserContextSurface from './DesktopBrowserContextSurface.vue'
import DesktopChangesContextSurface from './DesktopChangesContextSurface.vue'
import DesktopFilesContextSurface from './DesktopFilesContextSurface.vue'
import DesktopTaskContextPanel from './DesktopTaskContextPanel.vue'
import WorkspaceRuntimePrompt from './WorkspaceRuntimePrompt.vue'

const props = defineProps<{
  panel: TaskResourcePanel
  browserApi: DesktopBrowserApi
  groupId: string
  hostWindow: Window
  windows: ContextPanelGroupTarget[]
  tabs: ContextPanelTab[]
  views: ContextResourceViews
  context: TaskChatWorkspace['context']
  language: BuddyLocale
  visible: boolean
}>()

const emit = defineEmits<{ focusTab: [tab: TaskContextTab | null] }>()
const DesktopBrowserTabOverview = defineAsyncComponent(() => import('./DesktopBrowserTabOverview.vue'))
const DesktopTerminalContextSurface = defineAsyncComponent(() => import('./terminal/DesktopTerminalContextSurface.vue'))

const { t } = useBuddyI18n(() => props.language)
const { controller, layout } = useWorkbench()
const message = useMessage()
const contextTarget = () => ({ groupId: props.groupId, scope: props.panel.scope.value })
const { actions, launch } = useWorkbenchLaunchers(controller, contextTarget)
const { actions: headerActions, launch: launchHeader } = useWorkbenchLaunchers(controller, contextTarget, 'resource.header')
const { browserGuests, clipboard } = useTaskEnvironment()
const main = computed(() => props.groupId === 'main')
const overviewOpen = shallowRef(false)
const dismissedHint = shallowRef('')
const detachBlocked = computed(() => {
  if (!main.value || props.tabs.every(tab => tab.movable))
    return undefined
  if (props.tabs.some(tab => props.panel.browserStates.value[tab.id]?.profileMode === 'incognito'))
    return t('desktop.context.groupPrivate')
  if (props.tabs.some(tab => tab.icon === 'browser' && !tab.movable && !props.panel.browserStates.value[tab.id]))
    return t('desktop.context.groupBrowserPending')
  return t('desktop.context.groupMoveUnsupported')
})
function detachGroup() {
  if (main.value && !detachBlocked.value)
    void props.panel.transferGroup('main', 'new')
}
const activeTab = computed(() => props.panel.groupActiveTab(props.groupId))
const repository = computed(() => props.visible && activeTab.value?.kind === 'view' ? repositoryTarget(layout.value.views[activeTab.value.viewId]) : undefined)
const viewGate = props.panel.runtimeGate.useFeatureGate(() => repository.value, () => 'repository')
const gate = shallowRef<RuntimeGate>()
watch([activeTab, () => props.visible], ([tab, visible]) => {
  if (!tab || (tab.kind !== 'files' && tab.kind !== 'terminal')) {
    gate.value = undefined
    return
  }
  if (visible)
    gate.value = props.panel.runtimeGate.gateFor(tab)
}, { immediate: true, flush: 'sync' })
watch([activeTab, () => gate.value?.stage, () => props.visible], ([tab, stage, visible]) => {
  if (visible && tab?.kind === 'terminal' && tab.runtimeTarget && (!gate.value || stage === 'ready'))
    void props.panel.resumeTerminal(tab)
}, { immediate: true })
const presentedBrowserTab = shallowRef<string | null>(null)
const unsupported = computed(() => props.groupId !== 'main' && activeTab.value && !props.panel.canPresentTab(activeTab.value))
const presentationPending = computed(() => activeTab.value?.kind === 'browser' && activeTab.value.id !== presentedBrowserTab.value)
function focus() {
  props.panel.focusGroup(props.groupId)
  emit('focusTab', activeTab.value)
}
function windowFocused() {
  props.panel.focusGroup(props.groupId)
  if (props.groupId !== 'main' || props.hostWindow.document.activeElement?.closest('[data-workbench-context]'))
    focus()
}
props.hostWindow.addEventListener('focus', windowFocused)
onScopeDispose(() => props.hostWindow.removeEventListener('focus', windowFocused))
async function add(id: string, header = false) {
  try {
    await (header ? launchHeader : launch)(id)
  }
  catch {
    message.error(t('desktop.context.controlFailed'))
  }
}
async function detachTabLive(tabId: string, placement: ContentWindowPlacement): Promise<LiveDetachHandle | null> {
  const newGroupId = await props.panel.detachTabLive(tabId, placement)
  if (!newGroupId)
    return null
  const entry = contentWindows.windows.value.find(item => item.id === newGroupId)
  if (!entry) {
    void props.panel.transferTab(tabId, 'origin')
    return null
  }
  return {
    nativeName: entry.nativeName,
    commitFloat: () => props.panel.focusWindow(newGroupId),
    commitToTarget: (targetId, zone) => props.panel.transferTab(tabId, targetId, zone.beforeId, zone.placement),
    revert: () => {
      void props.panel.transferTab(tabId, 'origin')
    },
  }
}
</script>

<template>
  <DesktopTaskContextPanel :class="{ 'flex-1 min-h-0': groupId !== 'main' }" :active-tab-id="activeTab?.id ?? null" :presentation-pending="presentationPending" :group-id="groupId" :accepts-tab="(id, before) => panel.canInsertTab(id, groupId, before)" :detach-tab-live="detachTabLive" :windows="windows" :tabs="tabs" :language="language" :actions="actions" @focusin.capture="focus" @pointerdown.capture="focus" @add="add" @close-tab="panel.closeTab" @close-tabs="panel.closeTabs($event, groupId)" @move-tab="panel.moveTab" @transfer-tab="panel.transferTab" @transfer-group="panel.transferGroup(groupId, $event)" @pin-tab="panel.setTabPinned" @select-tab="panel.selectTab">
    <template #header-actions="{ groupMenu }">
      <ContentWindowTooltip v-for="entry in headerActions" :key="entry.id" trigger="hover" :show="dismissedHint === entry.id ? false : undefined" :delay="350" :animated="false" :keep-alive-on-hover="false" :style="{ pointerEvents: 'none' }">
        <template #trigger>
          <button type="button" :data-header-launcher="entry.id" :aria-label="entry.label" :disabled="entry.disabled" class="grid place-items-center h-[28px] w-[28px] p-0 bg-transparent hover:bg-hover border-0 rounded-[6px] text-muted cursor-pointer" @pointerenter="dismissedHint = ''" @pointerdown="dismissedHint = entry.id" @click="add(entry.id, true)">
            <WorkbenchLauncherIcon :icon="entry.icon" />
          </button>
        </template>
        {{ entry.label }}
      </ContentWindowTooltip>
      <slot v-if="main && $slots['header-actions']" name="header-actions" :group-menu="groupMenu" :detach-group="{ disabledReason: detachBlocked, run: detachGroup, empty: !tabs.length }" />
      <WorkbenchResourcePanelActions v-else independent :language="language" :group-menu="groupMenu" />
    </template>
    <DesktopBrowserTabOverview v-if="overviewOpen" :panel="panel" :guests="browserGuests" :language="language" @dismiss="overviewOpen = false" />
    <div v-if="unsupported" class="m-auto max-w-80 p-4 text-sm text-muted" role="status">
      {{ t('desktop.context.moveUnsupported') }}
    </div>
    <WorkspaceRuntimePrompt
      v-if="!unsupported && gate && activeTab && (gate.stage !== 'ready' || activeTab.kind === 'terminal')"
      :gate="gate" :terminal="activeTab.kind === 'terminal'" :return-to-terminal="activeTab.kind === 'terminal' && !!activeTab.sessionId" :language="language"
      @run="panel.runtimeGate.run(gate, $event)" @dismiss="panel.setTerminalRuntimeTarget(activeTab.id)"
    />
    <DesktopFilesContextSurface v-else-if="!unsupported && activeTab?.kind === 'files' && visible" :key="activeTab.id" :tab="activeTab" :runtime="gate" :file-preview="views.files(activeTab.id)" :files="context.files" :language="language" :panel="panel" :group-id="groupId">
      <template #file-toolbar="bindings">
        <slot name="file-toolbar" v-bind="bindings" />
      </template>
      <template #file="bindings">
        <slot name="file" v-bind="bindings" :visible="visible" />
      </template>
    </DesktopFilesContextSurface>
    <DesktopChangesContextSurface v-if="activeTab?.kind === 'changes'" :key="activeTab.id" :tab="activeTab" :changes="views.changes(activeTab.id)" :language="language" />
    <DesktopBrowserContextSurface :tab="activeTab?.kind === 'browser' ? activeTab : null" :api="browserApi" :open-local-file="panel.openBrowserAddressFile" :guest-host="browserGuests" :state="activeTab ? panel.browserStates.value[activeTab.id] ?? null : null" :can-move-tab="!!activeTab && panel.canTransferTab(activeTab.id)" :update-state="panel.updateBrowserState" :session-ready="panel.retainBrowserSession" :language="language" :visible="visible && activeTab?.kind === 'browser'" @new-incognito-tab="activeTab && panel.addIncognitoTab(activeTab.id, $event)" @detach-tab="activeTab && panel.transferTab(activeTab.id, 'new')" @manage-tabs="overviewOpen = true" @presented="presentedBrowserTab = $event" />
    <DesktopTerminalContextSurface
      v-if="visible && activeTab?.kind === 'terminal' && activeTab.sessionId && !activeTab.runtimeTarget" :key="activeTab.id"
      :session-id="activeTab.sessionId" :focus-new="!!activeTab.cwd" :api="panel.terminalApi" :language="language" :restarting="panel.isTerminalStarting(activeTab.id)" @restart="panel.restartTerminal(activeTab.id)"
    />
    <DesktopArtifactContextSurface v-if="!unsupported && activeTab?.kind === 'artifact'" :key="activeTab.id" :position="views.artifact(activeTab.id, activeTab.artifact.updatedAt)" :artifact="activeTab.artifact" :provider-id="activeTab.providerId" :tab-id="activeTab.id" :visible="visible" :language="language" :view-mode="activeTab.viewMode" :read-artifact-text="context.readArtifactText" :resolve-task-file="context.resolveTaskFile" :write-clipboard-text="clipboard.writeText" @position="views.saveArtifactPosition" @open-link="panel.openDocumentLink(activeTab.id, activeTab.artifact, $event)" @update:view-mode="panel.setArtifactViewMode(activeTab.id, $event)" />
    <template v-if="!unsupported && activeTab?.kind === 'view'">
      <WorkspaceRuntimePrompt v-if="viewGate && viewGate.stage !== 'ready'" :gate="viewGate" :language="language" @run="panel.runtimeGate.run(viewGate, $event)" />
      <slot v-else name="view" :view-id="activeTab.viewId" :visible="visible" />
    </template>
  </DesktopTaskContextPanel>
</template>
