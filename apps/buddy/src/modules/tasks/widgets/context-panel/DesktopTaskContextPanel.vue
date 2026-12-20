<script setup lang="ts">
import type { ContentWindowPlacement } from '@buddy-electron/shared/desktopApi'
import type { ContextPanelGroupTarget, ContextPanelTab } from '../../model/context-panel/taskContextPanel'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import type { LiveDetachHandle } from '@/platform/desktop/chromeTabDrag'
import type { ResourceGroupMenu } from '@/workbench/browser/useResourcePanelMenu'
import type { WorkbenchLauncherAction } from '@/workbench/browser/useWorkbenchLaunchers'
import { browserFaviconSchema } from '@buddy-shared/browser/browserDesktopSchemas'
import { Code16Regular, Globe16Regular, WindowConsole20Regular } from '@vicons/fluent'
import { reactive } from 'vue'
import { FileIcon, FolderIcon } from '@/shared/ui/file-icon'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import WorkbenchLauncherIcon from '@/workbench/browser/WorkbenchLauncherIcon.vue'
import WorkbenchResourcePanel from '@/workbench/browser/WorkbenchResourcePanel.vue'

defineProps<{
  activeTabId: string | null
  presentationPending?: boolean
  groupId: string
  acceptsTab: (id: string, beforeId: string | null) => boolean
  detachTabLive?: (tabId: string, placement: ContentWindowPlacement) => Promise<LiveDetachHandle | null>
  windows: ContextPanelGroupTarget[]
  actions: readonly WorkbenchLauncherAction[]
  language: BuddyLocale
  tabs: readonly ContextPanelTab[]
}>()
const emit = defineEmits<{
  add: [id: string]
  closeTab: [tabId: string]
  closeTabs: [tabIds: readonly string[]]
  moveTab: [tabId: string, targetId: string]
  transferTab: [tabId: string, groupId: string, beforeId?: string | null, placement?: ContentWindowPlacement]
  transferGroup: [groupId: string]
  pinTab: [tabId: string, pinned: boolean]
  selectTab: [tabId: string]
}>()
defineSlots<{ 'default'?: () => unknown, 'header-actions'?: (props: { groupMenu: ResourceGroupMenu }) => unknown, 'toolbar'?: () => unknown }>()

const failedFavicons = reactive(new WeakSet<ContextPanelTab>())
function canDisplayFavicon(tab: ContextPanelTab) {
  return tab.icon === 'browser' && !!tab.favicon && !failedFavicons.has(tab) && browserFaviconSchema.safeParse(tab.favicon).success
}
</script>

<template>
  <WorkbenchResourcePanel :group-id="groupId" :accepts-tab="acceptsTab" :detach-tab-live="detachTabLive" :windows="windows" :active-tab-id="activeTabId" :presentation-pending="presentationPending" :tabs="tabs" :language="language" :actions="actions" @transfer-tab="(id, group, beforeId, placement) => emit('transferTab', id, group, beforeId, placement)" @transfer-group="emit('transferGroup', $event)" @add="emit('add', $event)" @close-tab="emit('closeTab', $event)" @close-tabs="emit('closeTabs', $event)" @move-tab="(id, targetId) => emit('moveTab', id, targetId)" @pin-tab="(id, pinned) => emit('pinTab', id, pinned)" @select-tab="emit('selectTab', $event)">
    <template #icon="{ tab }">
      <WorkbenchLauncherIcon v-if="tab.launcherIcon" :icon="tab.launcherIcon" />
      <FileIcon v-else-if="tab.icon === 'file'" :name="tab.fileName ?? tab.title" />
      <FolderIcon v-else-if="tab.icon === 'folder'" class="desktop-task-context-panel__folder-icon w-4 h-4 flex-none" />
      <img v-else-if="canDisplayFavicon(tab)" :key="tab.favicon" :src="tab.favicon" alt="" aria-hidden="true" draggable="false" class="w-4 h-4 flex-none object-contain pointer-events-none" @error="failedFavicons.add(tab)">
      <DesktopIcon v-else :component="tab.icon === 'terminal' ? WindowConsole20Regular : tab.icon === 'browser' ? Globe16Regular : Code16Regular" />
    </template>
    <template v-if="$slots.toolbar" #toolbar>
      <slot name="toolbar" />
    </template>
    <template v-if="$slots['header-actions']" #header-actions="bindings">
      <slot name="header-actions" v-bind="bindings" />
    </template>
    <slot />
  </WorkbenchResourcePanel>
</template>
