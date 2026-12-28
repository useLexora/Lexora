<script setup lang="ts">
import type { DesktopTaskPinnedItem } from '@buddy-electron/shared/desktopApi'
import type { LocalConversationSummary } from '@buddy-shared/conversation/conversationApi'
import type { TaskIndex } from '../../contracts'
import { computed } from 'vue'
import { useDesktopUi } from '@/shared/ui/desktopUiContext'
import DesktopTaskIndex from '../task-index/DesktopTaskIndex.vue'

const props = defineProps<{
  activeTaskId: string | null
  pendingTaskIds?: readonly string[]
  index: TaskIndex
  tasks?: ReadonlyArray<LocalConversationSummary>
}>()
const emit = defineEmits<{
  openTask: [id: string]
  newTask: [spaceId?: string | null]
  deleteTask: [conversationId: string, expectedRevision?: number]
  renameTask: [conversationId: string, title: string, expectedTitleRevision?: number]
  updatePinnedItems: [items: DesktopTaskPinnedItem[]]
}>()
const { language, appSidebarCollapsed } = useDesktopUi()
const tasks = computed(() => props.tasks ?? props.index.tasks.value)

function deleteTask(conversationId: string, expectedRevision?: number) {
  emit('deleteTask', conversationId, expectedRevision)
}

function renameTask(conversationId: string, title: string, expectedTitleRevision?: number) {
  emit('renameTask', conversationId, title, expectedTitleRevision)
}

function updatePinnedItems(items: DesktopTaskPinnedItem[]) {
  emit('updatePinnedItems', items)
}
</script>

<template>
  <DesktopTaskIndex
    :pending-conversation-ids="pendingTaskIds"
    :active-conversation-id="activeTaskId"
    :marks="index.marks"
    :app-sidebar-collapsed="appSidebarCollapsed"
    :language="language"
    :pinned-items="index.pinnedItems.value"
    :sidebar="index.sidebar"
    :history="index.history"
    :archive="index.archive"
    :spaces="index.spaces.value"
    :select-space-directory="index.selectSpaceDirectory"
    :tasks="tasks"
    :activities="index.activities.value"
    :create-space="index.createSpace"
    :move-task-to-space="index.moveTaskToSpace"
    :update-space="index.updateSpace"
    @delete-space="index.deleteSpace"
    @delete-task="deleteTask"
    @new-task="emit('newTask', $event)"
    @open-space-directory="index.openSpaceDirectory"
    @open-task="emit('openTask', $event)"
    @rename-task="renameTask"
    @update-pinned-items="updatePinnedItems"
  />
</template>
