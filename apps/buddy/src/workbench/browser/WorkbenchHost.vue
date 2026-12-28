<script setup lang="ts">
import type { WorkbenchMountTarget } from '@buddy-shared/workbench/workbenchUi'
import type { DragEndEvent, DragStartEvent } from '@dnd-kit/vue'
import type { FileAutoSaveController } from '../common/fileAutoSave'
import type { DropPosition, ResourceRef, WorkbenchView } from '../common/workbench'
import type { WorkbenchController } from '../services/WorkbenchController'
import type { WorkingCopyService } from '../services/WorkingCopyService'
import type { ContentWindow } from '@/platform/desktop/contentWindows'
import { formatKeybinding, matchesKeybinding } from '@buddy-shared/shortcuts/keybinding'
import { workbenchMountKey } from '@buddy-shared/workbench/workbenchUi'
import { PointerActivationConstraints } from '@dnd-kit/dom'
import { DragDropProvider, DragOverlay, KeyboardSensor, PointerSensor } from '@dnd-kit/vue'
import { NInput, NModal } from 'naive-ui'
import { computed, onMounted, onScopeDispose, provide, shallowRef, triggerRef, watchEffect } from 'vue'
import { contentWindowDrag } from '@/platform/desktop/contentWindowDrag'
import { contentWindows } from '@/platform/desktop/contentWindows'
import { useOptionalWorkbenchUi } from '@/shared/ui/contributions/workbenchUiContext'
import { commandLabel } from '../common/workbench'
import { resolveWorkbenchDrop } from '../common/workbenchDrop'
import { workbenchLabels } from '../common/workbenchLabels'
import { useWorkbenchPanelPresentation } from './layout/useWorkbenchPanelPresentation'
import WorkbenchMountPortals from './mounts/WorkbenchMountPortals.vue'
import { useWorkbenchResize } from './useWorkbenchResize'
import { workbenchKey } from './workbenchContext'
import { createWorkbenchDragPlugins } from './workbenchDragPlugins'
import WorkbenchInteractionControls from './WorkbenchInteractionControls.vue'
import WorkbenchTaskWindows from './WorkbenchTaskWindows.vue'
import WorkbenchViewPortals from './WorkbenchViewPortals.vue'

const props = defineProps<{ controller: WorkbenchController, copies: WorkingCopyService, autoSave?: FileAutoSaveController, language: string, backupError: boolean, active: boolean, keybindings: Readonly<Record<string, readonly string[]>>, platform: string }>()
const emit = defineEmits<{ retryBackup: [], dropResource: [resource: ResourceRef, paneId: string, position: DropPosition] }>()
defineSlots<{ default: () => unknown, view: (props: { view: WorkbenchView, visible: boolean }) => unknown }>()
const ui = useOptionalWorkbenchUi()
const plugins = createWorkbenchDragPlugins()
const sensors = [PointerSensor.configure({ activationConstraints: () => [new PointerActivationConstraints.Distance({ value: 6 })] }), KeyboardSensor]
const resize = useWorkbenchResize(props.controller)
const resizingMain = computed(() => resize.activeDocument.value === document)
const panels = useWorkbenchPanelPresentation(props.controller, () => props.active)
const layout = shallowRef(props.controller.layout)
const revision = shallowRef(0)
const labels = computed(() => workbenchLabels(props.language))
const palette = shallowRef(false)
const paletteWindow = shallowRef<ContentWindow>()
const query = shallowRef('')
const commandFailed = shallowRef(false)
const dragging = shallowRef(false)
const mountPoints = shallowRef(new Map<string, HTMLElement>())
function registerMountPoint(target: WorkbenchMountTarget, element: HTMLElement, instanceId?: string): () => void {
  const unregisterPane = target === 'workbench' || (target === 'workbench.pane' && instanceId) ? ui?.panes?.register(target === 'workbench' ? null : instanceId!, element) : undefined
  const key = workbenchMountKey(target, instanceId)
  mountPoints.value = new Map(mountPoints.value).set(key, element)
  return () => {
    unregisterPane?.()
    if (mountPoints.value.get(key) === element) {
      const next = new Map(mountPoints.value)
      next.delete(key)
      mountPoints.value = next
    }
  }
}
const mounts = shallowRef(new Map<string, HTMLElement>())
function mountView(id: string, element: HTMLElement): () => void {
  mounts.value = new Map(mounts.value).set(id, element)
  return () => {
    if (mounts.value.get(id) === element) {
      const next = new Map(mounts.value)
      next.delete(id)
      mounts.value = next
    }
  }
}
function refresh() {
  layout.value = props.controller.layout
  triggerRef(layout)
  revision.value++
}
onScopeDispose(props.controller.subscribe(refresh))
onScopeDispose(props.copies.onDidChangeDirty(refresh).dispose)
function commandPane(entry?: ContentWindow) {
  return entry?.kind === 'task' ? props.controller.windowActivePane(entry.id) : undefined
}
const commands = computed(() => {
  void revision.value
  const paneId = commandPane(paletteWindow.value)
  if (paneId === null)
    return []
  return [...props.controller.registry.commands.values()].filter(command => !command.hidden && props.controller.commands.isEnabled(command.id, { source: 'palette', paneId })).map(command => ({ ...command, label: commandLabel(command) })).filter(command => command.label.toLowerCase().includes(query.value.toLowerCase()))
})
const dropPosition = shallowRef<{ paneId: string, position: DropPosition } | null>(null)
function viewVisible(id: string): boolean {
  const view = props.controller.layout.views[id]
  return !!view && mounts.value.has(id) && (panels.mainVisible.value || view.location !== 'main') && props.controller.matchesViewContext(view)
}
function viewTarget(id: string): HTMLElement | null {
  return mounts.value.get(id) ?? null
}
async function execute(id: string, source: 'palette' | 'shortcut' = 'palette', origin?: ContentWindow) {
  palette.value = false
  commandFailed.value = false
  try {
    const entry = source === 'palette' ? paletteWindow.value : origin
    if (entry && id === 'window.close') {
      await contentWindows.requestClose(entry)
    }
    else {
      const paneId = commandPane(entry)
      if (paneId !== null)
        await props.controller.commands.execute(id, { source, paneId })
    }
  }
  catch {
    commandFailed.value = true
  }
}
let windowDragStarted = false
function dragStart(event: DragStartEvent) {
  dragging.value = true
  const source = event.operation.source
  if (source?.type === 'workbench-task') {
    // Pinned list reorder owns the gesture inside the history list (R-06).
    // Window tear-off starts only after the pointer leaves the list (escalation).
    if (source.data.pinned) {
      windowDragStarted = false
      panels.beginDrag()
      return
    }
    windowDragStarted = source.data.startPointer?.(event.nativeEvent, source.element) === true
    if (!windowDragStarted)
      panels.beginDrag()
  }
}
function dragEnd(event: DragEndEvent) {
  dragging.value = false
  // Include late escalation from pinned list reorder → window tear-off (R-06).
  if (windowDragStarted || contentWindowDrag.session.value?.type === 'pointer') {
    windowDragStarted = false
    contentWindowDrag.finishPointer(event.nativeEvent, event.canceled)
    return
  }
  const source = event.operation.source
  let destination = dropPosition.value
  if (destination && event.nativeEvent?.type === 'pointerup') {
    const { clientX: x, clientY: y } = event.nativeEvent as PointerEvent
    const pane = source?.element?.ownerDocument.elementFromPoint(x, y)?.closest<HTMLElement>('[data-pane-id]')
    const position = pane && resolveWorkbenchDrop({ x, y }, pane.getBoundingClientRect())
    destination = pane?.dataset.paneId && position ? { paneId: pane.dataset.paneId, position } : null
  }
  panels.endDrag(!event.canceled && !!destination && !!source?.data.resource)
  dropPosition.value = null
  if (event.canceled || !destination)
    return
  if (source?.data.resource)
    emit('dropResource', source.data.resource as ResourceRef, destination.paneId, destination.position)
}
onScopeDispose(props.controller.registry.register('lexora.commandPalette', (scope) => {
  scope.command({ id: 'command.palette', label: () => labels.value.commands, keybinding: 'Mod+Shift+P', shortcutScope: 'application', execute: () => {
    palette.value = !palette.value
    query.value = ''
  } })
}))
const interactions = computed(() => {
  void revision.value
  return [...props.controller.interactions.entries.values()]
})
function keyboard(event: KeyboardEvent) {
  if (event.currentTarget === window && event.key === 'Escape' && !event.defaultPrevented && !event.isComposing && interactions.value.length) {
    event.preventDefault()
    props.controller.interactions.end(interactions.value.at(-1)!.id)
    return
  }
  if (event.isComposing || event.defaultPrevented || event.repeat)
    return
  if ((event.target as Element | null)?.closest('[role="dialog"], .n-modal'))
    return
  const owner = event.currentTarget as Window
  const entry = contentWindows.windows.value.find(item => item.window === owner)
  if (entry && props.keybindings['window.close']?.some(binding => matchesKeybinding(event, binding, props.platform))) {
    event.preventDefault()
    void contentWindows.requestClose(entry).catch(() => {
      commandFailed.value = true
    })
    return
  }
  const paneId = commandPane(entry)
  if (paneId === null)
    return
  const context = props.controller.commands.context({ source: 'shortcut', paneId })
  if (!context)
    return
  const taskArea = entry?.kind === 'task' || (!entry && props.active)
  const focusedContext = entry?.kind === 'context' || (context.values['focus.area'] === 'context' && !!owner.document.activeElement?.closest('[data-workbench-context]'))
  const command = [...props.controller.registry.commands.values()].find((item) => {
    if (item.shortcutScope !== 'application' && !taskArea && !focusedContext)
      return false
    if (item.shortcutScope === 'main' && (focusedContext || !taskArea))
      return false
    if (item.shortcutScope === 'context' && context.values['focus.area'] !== 'context')
      return false
    return (!item.enabled || item.enabled(context)) && props.keybindings[item.id]?.some(binding => matchesKeybinding(event, binding, props.platform))
  })
  if (command) {
    event.preventDefault()
    if (command.id === 'command.palette')
      paletteWindow.value = entry
    void execute(command.id, 'shortcut', entry)
  }
}
onMounted(() => {
  window.addEventListener('keydown', keyboard)
  watchEffect((cleanup) => {
    const entries = contentWindows.windows.value
    const listeners = entries.map((entry) => {
      const focus = () => {
        const pane = entry.kind === 'task' && props.controller.windowActivePane(entry.id)
        if (pane)
          props.controller.activate(pane)
      }
      entry.window.addEventListener('focus', focus)
      entry.window.addEventListener('keydown', keyboard)
      return () => {
        entry.window.removeEventListener('focus', focus)
        entry.window.removeEventListener('keydown', keyboard)
      }
    })
    if (paletteWindow.value && !entries.includes(paletteWindow.value)) {
      palette.value = false
      paletteWindow.value = undefined
    }
    cleanup(() => listeners.forEach(remove => remove()))
  })
})
onScopeDispose(() => window.removeEventListener('keydown', keyboard))
provide(workbenchKey, { panels, resize, controller: props.controller, copies: props.copies, autoSave: props.autoSave, layout, revision, mountPoints, registerMountPoint, labels, viewVisible, viewTarget, mountView, dropPosition })
</script>

<template>
  <DragDropProvider :sensors="sensors" :plugins="plugins" @drag-start="dragStart" @drag-end="dragEnd">
    <main class="workbench relative flex flex-1 min-w-0 min-h-0 flex-col" :class="{ 'is-dragging': dragging, 'is-resizing': resizingMain }" :style="{ '--workbench-resize-cursor': resize.cursor.value }" data-testid="workbench">
      <div v-if="backupError" class="py-[6px] px-[12px] text-fg bg-hover" role="alert">
        {{ labels.backupFailed }} <button type="button" @click="emit('retryBackup')">
          {{ labels.retry }}
        </button>
      </div>
      <div v-if="commandFailed" class="py-[6px] px-[12px] text-fg bg-hover" role="alert" @click="commandFailed = false">
        {{ labels.commandFailed }}
      </div>
      <slot />
      <div v-if="resizingMain" class="workbench__resize-shield fixed inset-0 z-9999" />
      <WorkbenchInteractionControls :entries="interactions" :language="language" @end="controller.interactions.end($event)" />
      <WorkbenchMountPortals />
      <WorkbenchTaskWindows />
      <WorkbenchViewPortals>
        <template #default="{ view, visible }">
          <slot name="view" :view="view" :visible="visible" />
        </template>
      </WorkbenchViewPortals>
      <NModal v-model:show="palette" :to="paletteWindow?.overlay" preset="card" :title="labels.commands" style="width: min(580px, 90vw); margin-top: 12vh" :bordered="false">
        <NInput v-model:value="query" :placeholder="labels.searchCommands" autofocus @keydown.enter.prevent.stop="commands[0] && execute(commands[0].id)" />
        <div class="workbench__commands flex flex-col max-h-[50vh] overflow-auto mt-[10px]">
          <button v-for="command in commands" :key="command.id" type="button" @click="execute(command.id)">
            <span>{{ command.label }}</span><kbd v-if="keybindings[command.id]?.[0]">{{ formatKeybinding(keybindings[command.id]![0]!, platform) }}</kbd>
          </button>
        </div>
      </NModal>
    </main>
    <DragOverlay :drop-animation="null">
      <template #default="{ source }">
        <div class="workbench__drag-ghost">
          <span class="workbench__drag-ghost-title">{{ source.data.title }}</span>
        </div>
      </template>
    </DragOverlay>
  </DragDropProvider>
</template>

<style scoped lang="scss">
.workbench__commands button { display: flex; justify-content: space-between; border: none; background: none; color: inherit; padding: 10px 8px; cursor: pointer; }
.workbench__commands button:hover, .workbench__commands button:focus-visible { background: var(--buddy-state-hover); }
.workbench__resize-shield { cursor: var(--workbench-resize-cursor); }
.workbench__drag-ghost {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  width: 60%;
  height: 100%;
  min-width: 0;
  padding: 0 10px;
  border: 1px solid color-mix(in srgb, var(--buddy-accent-solid) 70%, transparent);
  border-radius: 8px;
  background: color-mix(in srgb, var(--buddy-surface-raised) 62%, transparent);
  box-shadow: 0 6px 16px rgba(0, 0, 0, 0.12);
  color: var(--buddy-text-primary);
  font-size: 12px;
  font-weight: 500;
  opacity: 0.72;
}

.workbench__drag-ghost-title {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.workbench.is-resizing { user-select: none; }
.workbench.is-dragging { user-select: none; }
.workbench.is-dragging :deep(.workbench__view) { pointer-events: none; }
:global(body:has(.workbench.is-dragging)) { user-select: none !important; }
:global(body:has(.workbench.is-dragging) webview) { pointer-events: none !important; }
</style>
