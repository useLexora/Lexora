<script setup lang="ts">
import type { FileSelection } from '../../model/context-panel/fileDocuments'
import type { FileDocument, TaskFilesContextTab } from '../../model/context-panel/taskContextPanel'
import type { TaskResourcePanel } from '../../state/context-panel/useTaskResourcePanel'
import type { RuntimeGate } from '../../state/context-panel/useWorkspaceRuntimeGate'
import type { useWorkspaceFilePreview, WorkspaceFilesApi } from './useWorkspaceFilePreview'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { Box24Regular, DocumentCopy20Regular } from '@vicons/fluent'
import { useElementSize } from '@vueuse/core'
import { useMessage } from 'naive-ui'
import { computed, nextTick, shallowRef, useTemplateRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { WorkspaceExplorer } from '@/modules/files/ui'
import { ContentWindowTooltip } from '@/platform/desktop/contentWindowOverlays'
import DesktopContextSplit from '@/shared/ui/files/DesktopContextSplit.vue'
import DesktopFileAction from '@/shared/ui/files/DesktopFileAction.vue'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import { diffLayoutIcon } from '@/shared/ui/icon/diffLayoutIcon'
import DesktopTextComparison from '@/shared/ui/monaco/DesktopTextComparison.vue'
import { useWorkbenchLaunchers } from '@/workbench/browser/useWorkbenchLaunchers'
import { useWorkbench } from '@/workbench/browser/workbenchContext'
import WorkbenchLauncherIcon from '@/workbench/browser/WorkbenchLauncherIcon.vue'
import WorkbenchSurface from '@/workbench/browser/WorkbenchSurface.vue'
import { documentKey, documentPaths } from '../../model/context-panel/fileDocuments'
import { useTaskEnvironment } from '../../taskContext'
import DesktopDirectorySearch from './DesktopDirectorySearch.vue'
import DesktopFileOutline from './DesktopFileOutline.vue'
import DesktopFileTabs from './DesktopFileTabs.vue'
import { hasOutline } from './fileOutline'
import WorkspaceRuntimePrompt from './WorkspaceRuntimePrompt.vue'

const props = defineProps<{
  tab: TaskFilesContextTab
  panel: TaskResourcePanel
  runtime?: RuntimeGate
  groupId: string
  files: WorkspaceFilesApi
  filePreview: ReturnType<typeof useWorkspaceFilePreview>
  language: BuddyLocale
}>()
const { t } = useBuddyI18n(() => props.language)
const fileView = props.filePreview.current
const root = useTemplateRef<HTMLElement>('root')
const { width } = useElementSize(root)
const compact = computed(() => width.value > 0 && width.value < 500)
const dismissedHint = shallowRef('')
const comparison = computed(() => props.tab.comparisons?.active)
const active = computed(() => comparison.value ?? props.tab.target.path)
const content = useTemplateRef<HTMLElement>('content')
const { width: contentWidth } = useElementSize(content)
const split = shallowRef<boolean>()
const sideBySide = computed(() => split.value ?? contentWidth.value >= 720)
const expanded = computed(() => fileView.value?.treeVisible === true && (!compact.value || fileView.value.manualTree || !active.value || !!props.tab.treeTarget || fileView.value.sidebar !== 'files'))
watch([expanded, root], ([visible, element], _, cleanup) => {
  if (visible && element)
    cleanup(props.filePreview.show())
}, { flush: 'post' })
const treeTarget = computed(() => ({ ...props.tab.target, path: props.tab.treeTarget?.path ?? comparison.value?.path ?? props.tab.target.path }))
const paths = computed(() => documentPaths(props.tab))
const documents = computed(() => [...paths.value, ...props.tab.comparisons?.items ?? []])
const { controller, copies, layout } = useWorkbench()
const { remoteProgramTarget } = useTaskEnvironment()
const message = useMessage()
const tabs = useTemplateRef<InstanceType<typeof DesktopFileTabs>>('tabs')
const search = useTemplateRef<InstanceType<typeof DesktopDirectorySearch>>('search')
function contextTarget() {
  return { groupId: props.groupId, scope: props.panel.scope.value, fileTabId: props.tab.id }
}
const { actions, launch } = useWorkbenchLaunchers(controller, contextTarget, 'files.sidebar')
const views = computed(() => Object.values(layout.value.views).filter(view => view.state.contextTabId === props.tab.id))
const outline = useTemplateRef<InstanceType<typeof DesktopFileOutline>>('outline')
const activeView = computed(() => hasOutline(props.tab.target.path) ? views.value.find(view => view.resource.scheme === 'file' && view.resource.data.path === props.tab.target.path) : undefined)
const sidebarView = computed(() => views.value.find(view => view.state.sidebar === fileView.value?.sidebar))
const sidebarGate = props.panel.runtimeGate.useFeatureGate(() => props.tab.target, () => {
  if (!expanded.value)
    return
  if (fileView.value?.sidebar === 'search')
    return 'search'
  if (fileView.value?.sidebar === 'runtime')
    return 'optional'
  if (sidebarView.value && remoteProgramTarget(sidebarView.value, props.tab))
    return 'programs'
})
watch(() => sidebarGate.value?.stage, (stage) => {
  if (stage === 'ready' && sidebarGate.value?.feature === 'search')
    search.value?.focus()
}, { flush: 'post' })
const dirty = computed(() => new Set(views.value.filter(view => view.resource.scheme === 'file' && copies.get(view.resource)?.dirty).map(view => String(view.resource.data.path))))
const entries = computed(() => [
  { id: 'files', label: t(expanded.value && fileView.value?.sidebar === 'files' ? 'desktop.context.hideTree' : 'desktop.context.showTree'), nativeIcon: DocumentCopy20Regular, disabled: false },
  { id: 'search', label: t('desktop.files.search'), nativeIcon: null, disabled: false },
  ...props.runtime?.optionalUpdate ? [{ id: 'runtime', label: t('connectionRuntime.target'), nativeIcon: Box24Regular, disabled: false }] : [],
])
let launchingSidebar: string | undefined
watch([actions, entries, fileView, sidebarView], ([items, builtins, view, sidebar]) => {
  if (view && view.sidebar !== launchingSidebar && !builtins.some(e => e.id === view.sidebar) && (!items.some(e => e.id === view.sidebar) || !sidebar))
    view.sidebar = 'files'
}, { immediate: true })
watch([views, () => props.tab.comparisons], ([current, comparisons]) => {
  const removed = comparisons?.items.filter(item => !current.some(view => view.id === item.viewId))
  if (removed?.length)
    props.panel.removeComparisons(props.tab.id, removed)
}, { immediate: true })
watch(comparison, (next) => {
  if (next && compact.value && fileView.value)
    fileView.value.treeVisible = false
})
function selectDocument(item: FileDocument) {
  if (typeof item === 'string')
    props.panel.selectFile(props.tab.id, item)
  else
    props.panel.selectComparison(props.tab.id, item)
}
async function closeDocuments(items: FileDocument[]) {
  const id = props.tab.id
  const files = items.filter(item => typeof item === 'string')
  if (files.length && !await props.panel.closeDocuments(id, files))
    return
  const comparisons = items.filter(item => typeof item !== 'string')
  if (comparisons.length)
    props.panel.removeComparisons(id, comparisons)
}
function jumpToOutline(location: { line: number, column: number, length: number }) {
  const view = activeView.value
  if (view)
    controller.updateView(view.id, { state: { ...view.state, fileSelection: { ...location } } })
}
function select(path: string, selection?: FileSelection) {
  if (fileView.value?.sidebar === 'files')
    fileView.value.manualTree = true
  else if (compact.value && fileView.value)
    fileView.value.treeVisible = false
  props.panel.selectFile(props.tab.id, path, selection)
}
async function openInTab(path: string) {
  const result = await controller.commands.execute('file.openInTab', { contextTarget: contextTarget(), source: 'menu', arguments: path }).catch(() => null)
  if (result?.status !== 'completed' || !result.result)
    message.error(t('desktop.context.controlFailed'))
}
function reveal(path: string, kind: 'file' | 'directory') {
  props.panel.revealInTree(props.tab.id, path, kind)
}
async function show(id: string, names?: boolean) {
  const view = fileView.value
  if (!view)
    return
  if (names === undefined && expanded.value && view.sidebar === id) {
    view.treeVisible = false
    return
  }
  if (id === 'search' && names !== undefined)
    view.search.names = names
  view.manualTree = true
  view.treeVisible = true
  view.sidebar = id
  if (id === 'search') {
    await nextTick()
    search.value?.focus()
  }
  else if (id !== 'files' && id !== 'runtime') {
    launchingSidebar = id
    try {
      if (await launch(id) && sidebarView.value)
        return
    }
    catch {
      message.error(t('desktop.context.controlFailed'))
    }
    finally {
      if (launchingSidebar === id)
        launchingSidebar = undefined
    }
    if (view.sidebar === id)
      view.sidebar = 'files'
  }
}
function shortcut(event: KeyboardEvent) {
  if (event.isComposing || event.altKey || !(event.ctrlKey || event.metaKey))
    return
  const key = event.key.toLowerCase()
  if (key === 'p' && !event.shiftKey) {
    void show('search', true)
  }
  else if ((key === 'f' || key === 'h') && event.shiftKey) {
    if (key === 'h' && fileView.value)
      fileView.value.search.replacing = true
    void show('search', false)
  }
  else if (key === 'e' && event.shiftKey) {
    void show('files')
  }
  else if (key === 'f') {
    const button = (event.currentTarget as HTMLElement).querySelector<HTMLButtonElement>('[data-file-find]')
    if (!button)
      return
    button.click()
  }
  else if (key === 'tab') {
    tabs.value?.cycle(event.shiftKey ? -1 : 1)
  }
  else if (key === 'o' && event.shiftKey && outline.value) {
    outline.value.open()
  }
  else {
    return
  }
  event.preventDefault()
  event.stopPropagation()
}
</script>

<template>
  <div v-if="fileView" ref="root" :class="{ 'is-browsing': compact && (!active || fileView.sidebar === 'search') && expanded }" class="file-workbench flex min-h-0 min-w-0 flex-1 overflow-hidden" @keydown.capture="shortcut">
    <DesktopContextSplit v-model:width="fileView.treeWidth" :tree-visible="expanded">
      <div ref="content" class="relative flex flex-1 min-w-0 min-h-0 flex-col">
        <DesktopFileTabs
          v-if="active" ref="tabs" v-model:wrap="fileView.wrap" :documents="documents" :root-name="tab.rootName" :active="active" :dirty="dirty" :language="language"
          @select="selectDocument" @close="closeDocuments" @open-in-tab="openInTab" @reveal="reveal" @copy="files.copyFilePath({ ...tab.target, path: $event }).catch(() => message.error(t('desktop.artifacts.copyPathFailed')))"
        >
          <template #outline>
            <DesktopFileOutline v-if="!comparison && activeView" :key="activeView.id" ref="outline" :resource="activeView.resource" :view-key="activeView.id" :host="content" :language="language" @jump="jumpToOutline" />
          </template>
          <DesktopFileAction v-if="comparison" :icon="diffLayoutIcon(sideBySide)" :label="t(sideBySide ? 'desktop.context.inlineDiff' : 'desktop.context.splitDiff')" @click="split = !sideBySide" />
          <slot v-else name="file-toolbar" :tab="tab" />
        </DesktopFileTabs>
        <div v-if="comparison" :key="documentKey(comparison)" class="flex-1 min-w-0 min-h-0" :data-comparison="comparison.group">
          <DesktopTextComparison :result="comparison.result" :path="comparison.path" :language="language" :wrap="fileView.wrap" :side-by-side="sideBySide" />
        </div>
        <slot v-else-if="tab.target.path" name="file" :tab="tab" :wrap="fileView.wrap" :set-wrap="(value: boolean) => fileView!.wrap = value" />
        <div v-else class="grid place-content-center flex-1 min-w-0 min-h-0 text-[12px] text-muted">
          <button type="button" class="border-0 rounded-[6px] p-2 bg-transparent hover:bg-hover text-inherit cursor-pointer inline-flex items-center gap-[8px]" @click="show('search', true)">
            <DesktopIcon name="toolSearch" :size="16" />{{ t('desktop.files.quick') }}
          </button>
        </div>
      </div>
      <template #tree>
        <template v-if="fileView.sidebar === 'files'">
          <div v-if="fileView.treeFailed" class="context-tree-error flex items-center justify-between gap-[8px] py-[8px] px-[12px] text-[11px] text-muted">
            <span>{{ t('desktop.context.directoryLoadFailed') }}</span>
            <button type="button" class="context-tree-retry border-0 bg-transparent p-0 text-accent cursor-pointer underline text-[11px]" @click="filePreview.refresh()">
              {{ t('desktop.context.retry') }}
            </button>
          </div>
          <WorkspaceExplorer
            v-model:expanded-keys="fileView.expandedKeys" v-model:anchor="fileView.anchor" :anchor-ready="fileView.anchorReady" :reveal="fileView.pendingReveal"
            :root-name="tab.rootName" :nodes="fileView.nodes" :loading-keys="fileView.loadingKeys" :target="treeTarget" :history="fileView.source.history"
            :language="language" :refresh="filePreview.refresh" :mutation="filePreview.mutation" :retry-history="fileView.source.retryHistory" :api="files" @revealed="fileView.pendingReveal = undefined" @select="select" @open-in-tab="openInTab"
          />
        </template>
        <WorkspaceRuntimePrompt
          v-else-if="sidebarGate && sidebarGate.stage !== 'ready'" :key="sidebarGate.feature" :gate="sidebarGate" :language="language" compact
          @run="panel.runtimeGate.run(sidebarGate, $event)" @dismiss="show('files')"
        />
        <DesktopDirectorySearch
          v-else-if="fileView.sidebar === 'search'" ref="search" :search="fileView.search" :paths="paths"
          :api="files" :target="tab.target" :language="language" @open="select"
        />
        <WorkbenchSurface v-else-if="sidebarView" :view-id="sidebarView.id" />
      </template>
    </DesktopContextSplit>
    <nav class="file-rail flex flex-none flex-col gap-[4px] p-[4px] border-l-1 border-l-solid border-l-border">
      <ContentWindowTooltip v-for="entry in [...entries, ...actions]" :key="entry.id" placement="left" trigger="hover" :show="dismissedHint === entry.id ? false : undefined" :delay="350" :animated="false" :keep-alive-on-hover="false" :style="{ pointerEvents: 'none' }">
        <template #trigger>
          <button type="button" :data-file-sidebar="entry.id" :aria-label="entry.label" :aria-pressed="expanded && fileView.sidebar === entry.id" :disabled="entry.disabled" class="ui-focus-ring grid place-items-center w-[29px] h-[30px] p-0 rounded-[6px] text-muted hover:(text-fg bg-hover) aria-pressed:(bg-selected text-selected-fg) border-0 bg-transparent cursor-pointer text-[18px]" @pointerenter="dismissedHint = ''" @pointerdown="dismissedHint = entry.id" @click="show(entry.id)">
            <template v-if="'nativeIcon' in entry">
              <DesktopIcon v-if="entry.nativeIcon" :component="entry.nativeIcon" :size="19" />
              <DesktopIcon v-else name="toolSearch" :size="19" />
            </template>
            <WorkbenchLauncherIcon v-else :icon="entry.icon" />
          </button>
        </template>
        {{ entry.label }}
      </ContentWindowTooltip>
    </nav>
  </div>
</template>

<style scoped lang="scss">
.is-browsing :deep(.desktop-context-split__content), .is-browsing :deep(.desktop-context-split__separator) { display: none; }
.is-browsing :deep(.desktop-context-split > aside) { flex: 1; }
</style>
