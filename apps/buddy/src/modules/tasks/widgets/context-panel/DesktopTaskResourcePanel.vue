<script setup lang="ts">
import type { DesktopBrowserApi } from '@buddy-electron/shared/desktopApi'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import type { TaskChatWorkspace } from '@/modules/tasks/contracts'
import type { TaskContextTab } from '@/modules/tasks/model/context-panel/taskContextPanel'
import type { TaskResourcePanel } from '@/modules/tasks/state/context-panel/useTaskResourcePanel'
import { resolveBuiltinFileOpening } from '@buddy-shared/files/fileOpening'
import { computed, onScopeDispose, shallowReactive, watchEffect } from 'vue'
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
const switchingProfiles = shallowReactive(new Set<string>())
const browserApi: DesktopBrowserApi = {
  ...browser,
  ensureSession: (conversation, key) => props.panel.ensureBrowserSession(conversation, key),
  async setProfileMode(sessionId, mode) {
    switchingProfiles.add(sessionId)
    try {
      return await browser.setProfileMode(sessionId, mode)
    }
    finally {
      switchingProfiles.delete(sessionId)
    }
  },
}
const { layout } = useWorkbench()
const opening = useFileOpening()
const views = useContextResourceViews(props.panel, props.context)
const mainWindow = window
const entries = computed(() => contentWindows.windows.value.filter(entry => entry.kind === 'context'))
function canSelectFile(path: string) {
  return !path || !opening || (opening.loaded.value && opening.resolve(path, 'inline').provider?.renderer !== 'extension')
}
function canMove(tab: TaskContextTab) {
  if (tab.kind === 'browser') {
    const state = props.panel.browserStates.value[tab.id]
    const presentation = browserGuests.presentations
    return state?.profileMode === 'default' && !switchingProfiles.has(state.sessionId)
      && (!presentation || (presentation.location(state.sessionId) === 'main' && !presentation.isMoving(state.sessionId)))
  }
  if (tab.kind === 'artifact' && tab.artifact.kind === 'file') {
    const providers = opening?.resolve(tab.artifact.name, 'standalone') ?? resolveBuiltinFileOpening(tab.artifact.name, 'standalone')
    const provider = tab.providerId ? providers.candidates.find(provider => provider.id === tab.providerId) : providers.provider
    return (!tab.providerId || !!provider) && provider?.renderer !== 'extension'
  }
  const workbenchViews = Object.values(layout.value.views)
  if (tab.kind === 'files') {
    if (!canSelectFile(tab.target.path))
      return false
    const owners = new Set(workbenchViews.filter(view => view.state.contextTabId === tab.id).map(view => view.id))
    return !workbenchViews.some(view => typeof view.state.inlineOwner === 'string' && owners.has(view.state.inlineOwner))
  }
  if (tab.kind === 'view') {
    const view = layout.value.views[tab.viewId]
    return !!view && ['files.editor', 'files.preview'].includes(view.type) && canSelectFile(view.title)
      && !workbenchViews.some(child => child.state.inlineOwner === view.id)
  }
  return true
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
  canMove,
}))
function present(tab: TaskContextTab) {
  const state = props.panel.browserStates.value[tab.id]
  const detached = !!state && browserGuests.presentations?.location(state.sessionId) === 'window'
  return { ...presentContextTab(tab, state, detached, t), movable: canMove(tab) }
}
const groups = computed(() => [null, ...entries.value].map((entry, index) => {
  const id = entry?.id ?? 'main'
  const tabs = props.panel.groupTabs(id).map(present)
  const title = entries.value.length > 1 ? t('desktop.context.windowNumber', { number: index }) : t('desktop.context.windowTitle')
  return { entry, id, title, tabs }
}))
const windows = computed(() => groups.value.filter(group => group.entry && props.panel.groupIds.value.includes(group.id)).map(({ id, title }) => ({ id, title })))
const fileSpacePickerOverlay = computed(() => {
  const groupId = props.panel.fileSpacePickerGroup.value
  if (groupId === 'main')
    return undefined
  return entries.value.find(entry => entry.id === groupId && !entry.window.closed)?.overlay
})
watchEffect(() => {
  for (const group of windows.value)
    contentWindows.setTitle(group.id, group.title)
})
</script>

<template>
  <DesktopFileSpacePicker :show="panel.fileSpacePickerOpen.value" :spaces="panel.filePickerSpaces.value" :overlay-target="fileSpacePickerOverlay" :language="language" @update:show="panel.setFileSpacePickerOpen" @select="(spaceId, directoryId) => panel.openFiles(spaceId, directoryId, panel.fileSpacePickerGroup.value)" />
  <Teleport v-for="{ entry, id, tabs } in groups" :key="id" :to="entry?.root ?? 'body'" :disabled="!entry">
    <ContentWindowScope :entry="entry">
      <DesktopContextResourceGroup :data-browser-context-window="entry?.nativeName" data-workbench-context :group-id="id" :host-window="entry?.window ?? mainWindow" :tabs="tabs" :windows="windows" :browser-api="browserApi" :views="views" :can-select-file="canSelectFile" :panel="panel" :context="context" :language="language" :visible="!!entry || visible" @focus-tab="emit('focusTab', $event)">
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
