<script setup lang="ts">
import type { DesktopBrowserApi } from '@buddy-electron/shared/desktopApi'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import type { TaskChatWorkspace } from '@/modules/tasks/contracts'
import type { TaskContextTab } from '@/modules/tasks/model/context-panel/taskContextPanel'
import type { TaskResourcePanel } from '@/modules/tasks/state/context-panel/useTaskResourcePanel'
import { INCOGNITO_TAB_PREFIX } from '@buddy-shared/browser/browserDesktopApi'
import { resolveBuiltinFileOpening } from '@buddy-shared/files/fileOpening'
import { computed, onScopeDispose, watchEffect } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { useFileOpening } from '@/modules/files'
import { useTaskEnvironment } from '@/modules/tasks/taskContext'
import { contentWindows } from '@/platform/desktop/contentWindows'
import ContentWindowScope from '@/platform/desktop/ContentWindowScope.vue'
import { useWorkbench } from '@/workbench/browser/workbenchContext'
import { presentContextTab } from './contextTabPresentation'
import DesktopContextResourceGroup from './DesktopContextResourceGroup.vue'
import DesktopFileSpacePicker from './DesktopFileSpacePicker.vue'
import { useContextResourceViews } from './useContextResourceViews'

const props = defineProps<{ panel: TaskResourcePanel, context: TaskChatWorkspace['context'], language: BuddyLocale, visible: boolean }>()
const emit = defineEmits<{ focusTab: [tab: TaskContextTab | null] }>()
const { t } = useBuddyI18n(() => props.language)
const { browser, browserGuests } = useTaskEnvironment()
const browserApi: DesktopBrowserApi = {
  ...browser,
  ensureSession: (conversation, key) => props.panel.ensureBrowserSession(conversation, key),
}
const { controller, revision } = useWorkbench()
const opening = useFileOpening()
const mainWindow = window
const entries = computed(() => contentWindows.windows.value.filter(entry => entry.kind === 'context'))
const views = useContextResourceViews(props.panel, props.context, () => [mainWindow, ...entries.value.map(entry => entry.window)])
function canPresent(tab: TaskContextTab) {
  if (tab.kind === 'view') {
    void revision.value
    const view = controller.layout.views[tab.viewId]
    return !!view && (view.resource.scheme === 'extension' || ['files.editor', 'files.preview'].includes(view.type))
  }
  if (tab.kind === 'artifact' && tab.artifact.kind === 'file') {
    const providers = opening?.resolve(tab.artifact.name, 'standalone') ?? resolveBuiltinFileOpening(tab.artifact.name, 'standalone')
    const provider = tab.providerId ? providers.candidates.find(provider => provider.id === tab.providerId) : providers.provider
    return (!tab.providerId || !!provider) && provider?.renderer !== 'extension'
  }
  return true
}
function canMove(tab: TaskContextTab) {
  if (tab.kind !== 'browser')
    return canPresent(tab)
  if (tab.browserKey?.startsWith(INCOGNITO_TAB_PREFIX))
    return false
  const state = props.panel.browserStates.value[tab.id]
  if (!state)
    return !tab.browserKey?.startsWith('agent:')
  const presentation = browserGuests.presentations
  return state.profileMode === 'default'
    && (!presentation || (presentation.location(state.sessionId) === 'main' && !presentation.isMoving(state.sessionId)))
}
onScopeDispose(props.panel.connectGroupWindows({
  open: async (id, placement, options) => {
    await contentWindows.open('context', t('desktop.context.windowTitle'), id, placement, options)
  },
  has: id => entries.value.some(entry => entry.id === id && !entry.window.closed),
  close: id => contentWindows.close(id),
  focus: id => contentWindows.focus(id),
  onCloseRequest: callback => contentWindows.onCloseRequest(entry => entry.kind === 'context' ? callback(entry.id) : undefined),
  onClosing: callback => contentWindows.onClosing((entry) => {
    if (entry.kind === 'context')
      callback(entry.id)
  }),
  canPresent,
  canMove,
}))
function present(tab: TaskContextTab) {
  const state = props.panel.browserStates.value[tab.id]
  const detached = !!state && browserGuests.presentations?.location(state.sessionId) === 'window'
  const presentation = presentContextTab(tab, state, detached, t)
  if (tab.kind === 'view') {
    void revision.value
    const resource = controller.layout.views[tab.viewId]?.resource
    if (resource?.scheme === 'extension' && typeof resource.data.launcherId === 'string')
      presentation.launcherIcon = controller.registry.launchers.get(resource.data.launcherId)?.icon
  }
  return { ...presentation, movable: canMove(tab) }
}
const groups = computed(() => [null, ...entries.value].map((entry, index) => {
  const id = entry?.id ?? 'main'
  const tabs = props.panel.groupTabs(id).map(present)
  return { entry, id, index, tabs }
}))
const windows = computed(() => groups.value
  .filter(group => group.entry && props.panel.groupIds.value.includes(group.id))
  .map(({ id, index }) => ({
    id,
    title: t('desktop.context.destinationWindow', { number: index }),
    windowTitle: entries.value.length > 1 ? t('desktop.context.windowNumber', { number: index }) : t('desktop.context.windowTitle'),
  })))
const fileSpacePickerOverlay = computed(() => {
  const groupId = props.panel.fileSpacePickerGroup.value
  if (groupId === 'main')
    return undefined
  return entries.value.find(entry => entry.id === groupId && !entry.window.closed)?.overlay
})
watchEffect(() => {
  for (const group of windows.value)
    contentWindows.setTitle(group.id, group.windowTitle)
})
</script>

<template>
  <DesktopFileSpacePicker :show="panel.fileSpacePickerOpen.value" :spaces="panel.filePickerSpaces.value" :overlay-target="fileSpacePickerOverlay" :language="language" @update:show="panel.setFileSpacePickerOpen" @select="(spaceId, directoryId) => panel.openFiles(spaceId, directoryId, panel.fileSpacePickerGroup.value)" />
  <Teleport v-for="{ entry, id, tabs } in groups" :key="id" :to="entry?.root ?? 'body'" :disabled="!entry">
    <ContentWindowScope :entry="entry">
      <DesktopContextResourceGroup :data-browser-context-window="entry?.nativeName" data-workbench-context :group-id="id" :host-window="entry?.window ?? mainWindow" :tabs="tabs" :windows="windows" :browser-api="browserApi" :views="views" :panel="panel" :context="context" :language="language" :visible="!!entry || visible" @focus-tab="emit('focusTab', $event)">
        <template v-if="!entry && $slots['header-actions']" #header-actions="bindings">
          <slot name="header-actions" v-bind="bindings" />
        </template>
        <template #file-toolbar="bindings">
          <slot name="file-toolbar" v-bind="bindings" />
        </template>
        <template #file="bindings">
          <slot name="file" v-bind="bindings" />
        </template>
        <template #view="bindings">
          <slot name="view" v-bind="bindings" />
        </template>
      </DesktopContextResourceGroup>
    </ContentWindowScope>
  </Teleport>
</template>
