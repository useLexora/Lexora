<script setup lang="ts">
import type { DesktopTaskPinnedItem } from '@buddy-electron/shared/desktopApi'
import type { DesktopShellBindings } from '../shell/desktopShellBindings'
import { computed, watch } from 'vue'
import { DesktopTaskIndexView } from '@/modules/tasks/ui'
import WorkbenchMountPoint from '@/workbench/browser/mounts/WorkbenchMountPoint.vue'
import { useWorkbench } from '@/workbench/browser/workbenchContext'
import {
  collectOpenDraftPlaceholders,
  draftPlaceholderId,
  mergeDraftPlaceholders,
  parseDraftPlaceholderId,
} from './taskDraftPlaceholders'

const props = defineProps<{ bindings: DesktopShellBindings }>()
const emit = defineEmits<{ navigate: [] }>()
defineSlots<{ footer?: () => unknown }>()
const { controller, revision } = useWorkbench()

const pendingTaskIds = computed(() => {
  void revision.value
  return [...controller.navigation.entries.values()].filter(entry => entry.status === 'loading' && entry.view.resource.scheme === 'task').map(entry => entry.view.resource.id)
})

const draftPlaceholders = computed(() => {
  void revision.value
  return collectOpenDraftPlaceholders(controller.layout.views)
})

const sidebarTasks = computed(() => mergeDraftPlaceholders(
  props.bindings.taskIndex.tasks.value,
  draftPlaceholders.value,
))

const activeSidebarId = computed(() => {
  void revision.value
  const viewId = props.bindings.workbench.activeViewId.value
  const view = viewId ? controller.layout.views[viewId] : null
  if (view?.resource.scheme === 'draft') {
    const id = draftPlaceholderId(view.resource.id)
    if (draftPlaceholders.value.some(placeholder => placeholder.id === id))
      return id
  }
  return props.bindings.workbench.activeTaskId.value
})

watch(draftPlaceholders, (drafts) => {
  const sidebar = props.bindings.taskIndex.sidebar
  for (const draft of drafts) {
    if (!draft.spaceId)
      continue
    void sidebar.setSectionExpanded('spaces', true)
    void sidebar.setSpaceExpanded(draft.spaceId, true)
  }
}, { immediate: true })

function findDraftView(draftId: string) {
  return Object.values(controller.layout.views).find(view => view.resource.scheme === 'draft' && view.resource.id === draftId)
}

function openTask(id: string) {
  emit('navigate')
  const draftId = parseDraftPlaceholderId(id)
  if (draftId) {
    const view = findDraftView(draftId)
    if (view)
      void props.bindings.workbench.showTaskInput(view.id)
    return
  }
  void props.bindings.workbench.openTask(id)
}

function newTask(spaceId: string | null = null) {
  emit('navigate')
  void props.bindings.workbench.newTask({ spaceId })
}

function deleteTask(id: string, expectedRevision?: number) {
  const draftId = parseDraftPlaceholderId(id)
  if (draftId) {
    const view = findDraftView(draftId)
    if (view)
      void controller.close(view.id)
    return
  }
  void props.bindings.taskIndex.deleteTask(id, expectedRevision)
}

function renameTask(id: string, title: string, expectedTitleRevision?: number) {
  if (parseDraftPlaceholderId(id))
    return
  void props.bindings.taskIndex.renameTask(id, title, expectedTitleRevision)
}

function updatePinnedItems(items: DesktopTaskPinnedItem[]) {
  void props.bindings.taskIndex.setPinnedItems(items.filter(item => item.kind !== 'conversation' || !parseDraftPlaceholderId(item.id)))
}
</script>

<template>
  <div id="desktop-task-history" class="desktop-task-history flex h-full min-h-0 min-w-0 flex-1 flex-col bg-workspace-sidebar">
    <WorkbenchMountPoint target="workbench.sidebar">
      <DesktopTaskIndexView
        v-if="bindings.lifecycle.state.value.hasBeenReady"
        :pending-task-ids="pendingTaskIds"
        :index="bindings.taskIndex"
        :tasks="sidebarTasks"
        :active-task-id="activeSidebarId"
        @open-task="openTask"
        @new-task="newTask"
        @delete-task="deleteTask"
        @rename-task="renameTask"
        @update-pinned-items="updatePinnedItems"
      />
    </WorkbenchMountPoint>
    <slot name="footer" />
  </div>
</template>
