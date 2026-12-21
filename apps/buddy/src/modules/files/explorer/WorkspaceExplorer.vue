<script setup lang="ts">
import type { LocalChatApi } from '@buddy-electron/shared/localChatApi'
import type { SpaceFileOperation, SpaceFileTarget } from '@buddy-shared/spaces/spaceFileApi'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import type { ExplorerNode } from '@/shared/ui/explorer/treeCollection'
import { ArrowClockwise16Regular, Dismiss20Regular, DocumentAdd20Regular, FolderAdd20Regular, SubtractSquare20Regular } from '@vicons/fluent'
import { NSpin } from 'naive-ui'
import { computed, onMounted, onScopeDispose, shallowRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { ContentWindowDropdown } from '@/platform/desktop/contentWindowOverlays'
import { loadDesktopAppInfo } from '@/platform/desktop/desktopCapabilities'
import ExplorerTree from '@/shared/ui/explorer/ExplorerTree.vue'
import DesktopFileAction from '@/shared/ui/files/DesktopFileAction.vue'
import DesktopFileLoading from '@/shared/ui/loading/DesktopFileLoading.vue'
import { useDelayedLoading } from '@/shared/ui/loading/useDelayedLoading'
import ExplorerNameDialog from './ExplorerNameDialog.vue'
import ExplorerRecovery from './ExplorerRecovery.vue'
import { useExplorerCommands } from './useExplorerCommands'

const props = defineProps<{
  nodes: readonly ExplorerNode[]
  loadingKeys: ReadonlySet<string>
  rootName: string
  rootReady: boolean
  target: SpaceFileTarget
  language: BuddyLocale
  api: Pick<LocalChatApi['spaces'], 'revealFile' | 'copyFilePath' | 'fileHistory' | 'acknowledgeFileOperation' | 'cancelFileOperation' | 'onFilesChanged'>
  load: (node: ExplorerNode) => Promise<void>
  refresh: () => Promise<void>
}>()
const emit = defineEmits<{ select: [key: string], openInTab: [path: string] }>()
const { t } = useBuddyI18n(() => props.language)
const expandedKeys = defineModel<string[]>('expandedKeys', { required: true })
const menu = shallowRef<{ node: ExplorerNode | null } | null>(null)
const menuPosition = shallowRef({ x: 0, y: 0 })
const recoveryFailed = shallowRef(false)
const recoveryOperations = shallowRef<SpaceFileOperation[]>([])
const platform = shallowRef<string | null>(null)
const commands = useExplorerCommands({
  target: () => props.target,
  language: () => props.language,
  api: props.api,
  refresh: () => props.refresh(),
})
const { labels, busy, nameRequest, nameError, canReveal, canPaste, environment } = commands
const error = shallowRef('')
const showRefreshing = useDelayedLoading(() => props.loadingKeys.has('') && props.nodes.length > 0)
const showBusy = useDelayedLoading(() => !!busy.value && !nameRequest.value)
onMounted(async () => {
  try {
    platform.value = (await loadDesktopAppInfo()).platform
  }
  catch { error.value = labels.value.failure }
})
const menuOptions = computed(() => {
  const node = menu.value?.node
  const file = node?.kind === 'file'
  const text = labels.value
  return [
    { key: 'preview', label: t('desktop.files.openInTab'), show: file },
    { key: 'newFile', label: text.newFile, show: !file },
    { key: 'newFolder', label: text.newFolder, show: !file },
    { key: 'reveal', label: text.reveal, show: canReveal.value },
    { key: 'clipboard-divider', type: 'divider' as const },
    { key: 'cut', label: text.cut, show: !!node },
    { key: 'copy', label: text.copy, show: !!node },
    { key: 'paste', label: text.paste, disabled: !canPaste.value, show: !file || canPaste.value },
    { key: 'copyPath', label: text.copyPath, show: !!node },
    { key: 'manage-divider', type: 'divider' as const },
    { key: 'rename', label: text.rename, show: !!node },
    { key: 'trash', label: text.trash, show: !!node },
    { key: 'refresh', label: text.refresh, show: !file },
  ]
})
async function refreshRecovery() {
  const target = { ...props.target }
  try {
    const result = await props.api.fileHistory(target)
    if (props.target.directoryId === target.directoryId && props.target.revision === target.revision) {
      recoveryFailed.value = false
      recoveryOperations.value = result.filter(operation => operation.status === 'needs-recovery')
    }
  }
  catch {
    if (props.target.directoryId === target.directoryId && props.target.revision === target.revision)
      recoveryFailed.value = true
  }
}
watch(() => props.rootReady, (ready) => {
  if (ready)
    void refreshRecovery()
}, { immediate: true })
let timer: ReturnType<typeof setTimeout> | undefined
onScopeDispose(props.api.onFilesChanged((event) => {
  if (event.directoryId !== props.target.directoryId || event.directoryRevision !== props.target.revision)
    return
  clearTimeout(timer)
  timer = setTimeout(() => void refreshRecovery(), 250)
}))
onScopeDispose(() => clearTimeout(timer))
function contextmenu(node: ExplorerNode | null, event: MouseEvent) {
  if (!busy.value && !node?.disabled) {
    menuPosition.value = { x: event.clientX, y: event.clientY }
    menu.value = { node }
  }
}
function selectCommand(command: string) {
  const node = menu.value?.node ?? null
  menu.value = null
  if (command === 'preview' && node?.kind === 'file')
    emit('openInTab', node.key)
  else
    void commands.command(command, node)
}
async function acknowledge(operation: SpaceFileOperation) {
  await props.api.acknowledgeFileOperation({ ...props.target, operationId: operation.operationId }).catch(() => error.value = labels.value.recoveryFailure)
  await refreshRecovery()
}
</script>

<template>
  <div class="workspace-explorer flex min-h-0 flex-1 flex-col">
    <div class="explorer-toolbar">
      <span class="explorer-root min-w-0 truncate" :role="showBusy ? 'status' : undefined">{{ showBusy ? labels.busy : rootName }}</span>
      <NSpin v-if="showRefreshing || showBusy" :size="12" class="mr-[4px]" />
      <DesktopFileAction v-if="showBusy" :icon="Dismiss20Regular" :label="labels.cancel" @click="commands.cancel()" />
      <DesktopFileAction v-else :icon="DocumentAdd20Regular" :label="labels.newFile" :disabled="!!busy" @click="commands.command('newFile', null)" />
      <DesktopFileAction :icon="FolderAdd20Regular" :label="labels.newFolder" :disabled="!!busy" @click="commands.command('newFolder', null)" />
      <DesktopFileAction :icon="ArrowClockwise16Regular" :label="labels.refresh" @click="refresh()" />
      <DesktopFileAction :icon="SubtractSquare20Regular" :label="labels.collapse" @click="expandedKeys = []" />
    </div>
    <div v-if="error || (rootReady && recoveryFailed)" class="explorer-notice" role="alert">
      <span>{{ error || labels.failure }}</span>
    </div>
    <div class="relative flex min-h-0 flex-1 flex-col">
      <DesktopFileLoading v-if="!nodes.length && loadingKeys.has('')" class="absolute inset-0" :loading="true" tree :label="t('desktop.loading.pane')" />
      <ExplorerTree v-model:expanded-keys="expandedKeys" :loading-keys="loadingKeys" :aria-busy="loadingKeys.has('')" :nodes="nodes" :selected-key="target.path || null" :language="language" :load="load" @select="emit('select', $event)" @contextmenu="contextmenu" @command="commands.command" />
    </div>
    <ExplorerRecovery v-if="recoveryOperations.length" :operations="recoveryOperations" :language="language" :busy="!!busy" @acknowledge="acknowledge" />
    <ContentWindowDropdown :show="!!menu" :x="menuPosition.x" :y="menuPosition.y" :options="menuOptions" trigger="manual" placement="bottom-start" @select="selectCommand" @clickoutside="menu = null" @update:show="show => !show && (menu = null)" />
    <ExplorerNameDialog :request="nameRequest" :error="nameError" :busy="!!busy" :language="language" :platform="environment === 'wsl' || environment === 'ssh' ? 'linux' : platform" @finish="commands.finishName" @edit="commands.clearNameError" />
  </div>
</template>

<style scoped lang="scss">
.workspace-explorer { container-type: inline-size; }
@container (max-width: 157px) {
  .explorer-root { display: none; }
  .workspace-explorer .explorer-toolbar { justify-content: space-evenly; padding: 0; }
}
.explorer-toolbar {
  display: flex;
  align-items: center;
  min-height: 34px;
  padding: 0 6px 0 12px;
  gap: 2px;
  color: var(--buddy-text-secondary);
}
.explorer-root {
  flex: 1;
  font-weight: 500;
  font-size: 12px;
}
.explorer-notice {
  padding: 6px 10px;
  font-size: 11px;
  color: var(--buddy-status-warning-text);
  display: flex;
  gap: 6px;
}
.explorer-notice button {
  margin-left: auto;
  border: 0;
  background: transparent;
  color: inherit;
  cursor: pointer;
}
</style>
