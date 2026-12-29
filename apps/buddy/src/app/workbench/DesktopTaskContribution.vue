<script setup lang="ts">
import type { DropdownOption } from 'naive-ui'
import type { TaskCapability } from '@/modules/tasks'
import type { ContentDragMove } from '@/platform/desktop/contentWindowDrop'
import type { WorkbenchView } from '@/workbench/common/workbench'
import { Add20Regular } from '@vicons/fluent'
import { useMessage } from 'naive-ui'
import { computed, h, inject, onScopeDispose, shallowRef, watch } from 'vue'
import { translateBuddy } from '@/i18n/buddyI18n'
import { useTaskEnvironment, useTaskWindowActions } from '@/modules/tasks'
import { DesktopTaskEditor, DesktopTaskViewProvider } from '@/modules/tasks/ui'
import ContentWindowScope from '@/platform/desktop/ContentWindowScope.vue'
import { runtimeAvailabilityKey } from '@/platform/runtime/runtimeAvailability'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import { DetachWindowIcon, ReturnToMainWindowIcon } from '@/shared/ui/icon/windowTransferIcons'
import { useTaskErrorMessage } from '@/shared/ui/useTaskErrorMessage'
import WorkbenchPaneActions from '@/workbench/browser/WorkbenchPaneActions.vue'
import WorkbenchPaneTitle from '@/workbench/browser/WorkbenchPaneTitle.vue'
import { resourceKey } from '@/workbench/common/workbench'
import DesktopTaskLoading from './DesktopTaskLoading.vue'
import { useDesktopWorkbenchContext } from './desktopWorkbenchContext'
import { draftResource, parseTaskResource } from './taskResource'

const props = defineProps<{ view: WorkbenchView, visible: boolean }>()
const workbench = useDesktopWorkbenchContext()
const taskWindows = useTaskWindowActions()
const moveWindow: ContentDragMove | undefined = taskWindows ? (target, zone) => taskWindows.move({ viewId: props.view.id }, target, zone) : undefined
const entry = computed(() => workbench.taskWindows.entry(props.view.id))
const environment = useTaskEnvironment()
const task = shallowRef<TaskCapability | null>(null)
const failed = shallowRef(false)
const editorReady = shallowRef(false)
const runtime = inject(runtimeAvailabilityKey, null)
// Keep the panel's maintenance and recovery UI reachable during the initial load.
const editorTask = computed(() => editorReady.value || runtime?.loading.value || runtime?.failed.value ? task.value : null)
const taskResource = computed(() => parseTaskResource(props.view.resource))
const viewMode = computed<'chat' | 'canvas'>({
  get: () => props.view.state.viewMode === 'canvas' ? 'canvas' : 'chat',
  set: viewMode => workbench.controller.updateView(props.view.id, { state: { ...props.view.state, viewMode } }),
})
const notificationTarget = computed(() => {
  const target = environment.notificationTarget.value
  return target && target.conversationId === task.value?.session.activeTaskId.value
    && target.branchId === task.value?.workspace.session.activeBranchId.value
    && (!target.viewId || target.viewId === props.view.id)
    ? target
    : null
})
const context = computed(() => ({ ...environment, notificationTarget, tasks: task.value!, startTask: (spaceId: string | null = null) => task.value!.session.startTask(spaceId) }))
const message = useMessage()
const showTaskError = useTaskErrorMessage()
const newTaskActions = computed<DropdownOption[]>(() => {
  const command = workbench.controller.registry.commands.get('task.newInSpace')
  const move = taskWindows
    ? [{
        key: 'move-window',
        label: translateBuddy(workbench.language.value, entry.value ? 'desktop.tasks.returnToMain' : 'desktop.tasks.moveToWindow'),
        icon: () => h(DesktopIcon, { 'aria-hidden': true, 'component': entry.value ? ReturnToMainWindowIcon : DetachWindowIcon }),
      }]
    : []
  return command
    ? [...move, {
        key: command.id,
        label: translateBuddy(workbench.language.value, 'desktop.tasks.newTask'),
        icon: () => h(DesktopIcon, { component: Add20Regular }),
        disabled: !task.value,
      }]
    : move
})
async function selectAction(key: string | number, fallback?: (key: string | number) => void) {
  if (key !== 'move-window' && key !== 'task.newInSpace') {
    fallback?.(key)
    return
  }
  const command = key === 'move-window' ? entry.value ? 'task.returnToMain' : 'task.moveToWindow' : key
  try {
    await workbench.controller.commands.execute(command, { source: 'menu', viewId: props.view.id })
  }
  catch {
    message.error(translateBuddy(workbench.language.value, 'desktop.command.failed'))
  }
}
watch(() => {
  const current = task.value
  if (!current || current.workspace.status.isLoading.value)
    return false
  if (!current.session.activeTaskId.value)
    return true
  const state = current.workspace.restoration.state.value
  return state === 'ready' || state === 'failed' || state === 'conflict'
}, (ready) => {
  if (ready)
    editorReady.value = true
}, { flush: 'sync' })
watch(() => task.value?.workspace.status.conversationLoadFailed.value, (loadFailed) => {
  if (loadFailed)
    workbench.controller.navigation.fail(props.view.id)
})
watch(() => task.value?.workspace.status.errorMessage.value, (error) => {
  if (error) {
    showTaskError(error)
    task.value?.workspace.status.dismissError()
  }
})
watch(() => task.value?.session.spaceId.value, (spaceId) => {
  if (taskResource.value?.scheme === 'draft' && task.value && taskResource.value.data.spaceId !== spaceId)
    workbench.controller.updateView(props.view.id, { resource: draftResource(taskResource.value.id, spaceId ?? null) })
})
let loadVersion = 0
onScopeDispose(() => loadVersion++)
async function load() {
  const resource = taskResource.value
  if (!resource)
    return
  const version = ++loadVersion
  failed.value = false
  const matchesTask = task.value && resource.scheme === 'task'
    && task.value.session.activeTaskId.value === resource.id
    && (resource.data.branchId === undefined || task.value.workspace.session.activeBranchId.value === resource.data.branchId)
  if (!matchesTask) {
    task.value = null
    editorReady.value = false
  }
  try {
    const loaded = await workbench.pool.open(resource)
    if (version !== loadVersion)
      return
    task.value = loaded
  }
  catch {
    if (version === loadVersion) {
      failed.value = true
      workbench.controller.navigation.fail(props.view.id)
    }
  }
}
watch(() => resourceKey(props.view.resource), load, { immediate: true })
watch(() => task.value?.session.currentTitle.value, (title) => {
  if (title)
    workbench.controller.updateView(props.view.id, { title })
})
</script>

<template>
  <ContentWindowScope :entry="entry" body-only>
    <DesktopTaskViewProvider v-if="editorTask" :context="context">
      <DesktopTaskEditor
        v-model:view-mode="viewMode" :active="visible" :view-id="view.id" :reading-positions="workbench.readingPositions"
        :search-request="workbench.taskSearch.value?.viewId === view.id ? workbench.taskSearch.value : null"
        @close-search="workbench.taskSearch.value = null"
        @ready="workbench.controller.navigation.ready(view.id)"
      >
        <template #title>
          <WorkbenchPaneTitle :view="view" :detached="!!entry" :move-window="moveWindow" />
        </template>
        <template #actions="{ options, select, label }">
          <WorkbenchPaneActions :view-id="view.id" :detached="!!entry" :actions="[...options, ...newTaskActions]" :label="label" @select="selectAction($event, select)" @split="workbench.newTask({ spaceId: editorTask.session.spaceId.value, paneId: workbench.controller.owner(view.id)?.id, direction: $event })" />
        </template>
      </DesktopTaskEditor>
    </DesktopTaskViewProvider>
    <DesktopTaskLoading v-else :key="`${view.resource.scheme}:${view.resource.id}`" :failed="failed" @retry="load">
      <template #title>
        <WorkbenchPaneTitle :view="view" :detached="!!entry" :move-window="moveWindow" />
      </template>
      <template #actions>
        <WorkbenchPaneActions :view-id="view.id" :detached="!!entry" :actions="newTaskActions" @select="selectAction($event)" @split="workbench.newTask({ spaceId: task ? task.session.spaceId.value : taskResource?.scheme === 'draft' ? taskResource.data.spaceId : null, paneId: workbench.controller.owner(view.id)?.id, direction: $event })" />
      </template>
    </DesktopTaskLoading>
  </ContentWindowScope>
</template>
