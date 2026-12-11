<script setup lang="ts">
import type { WorkbenchPane } from '../common/workbench'
import { useDragDropMonitor, useDroppable } from '@dnd-kit/vue'
import { computed, useTemplateRef } from 'vue'
import { contentWindowDrag, vContentWindowDrop } from '@/platform/desktop/contentWindowDrag'
import WorkbenchSlot from '@/shared/ui/contributions/WorkbenchSlot.vue'
import { useProvideWorkbenchUiScope, useWorkbenchAnchor } from '@/shared/ui/contributions/workbenchUiContext'
import { resolveWorkbenchDrop } from '../common/workbenchDrop'
import WorkbenchMountPoint from './mounts/WorkbenchMountPoint.vue'
import { useWorkbench } from './workbenchContext'
import WorkbenchNavigationStatus from './WorkbenchNavigationStatus.vue'
import WorkbenchSurface from './WorkbenchSurface.vue'

const props = defineProps<{ pane: WorkbenchPane }>()
useProvideWorkbenchUiScope({ instanceId: () => props.pane.id })
const { controller, revision, labels, dropPosition } = useWorkbench()
const pending = computed(() => {
  void revision.value
  return controller.navigation.entries.get(props.pane.id)
})
const viewIds = computed(() => [props.pane.view, pending.value?.status === 'loading' ? pending.value.view.id : null].filter((id): id is string => !!id))
const element = useTemplateRef<HTMLElement>('element')
const focused = computed(() => {
  void revision.value
  const windowId = element.value?.closest<HTMLElement>('[data-content-window-id]')?.dataset.contentWindowId ?? 'main'
  return controller.windowRoot(windowId)?.kind === 'split' && controller.windowActivePane(windowId) === props.pane.id
})
useWorkbenchAnchor('workbench.pane', () => element.value)
useDroppable({ id: () => `pane:${props.pane.id}`, accept: 'workbench-task', element, data: () => ({ paneId: props.pane.id }) })
useDragDropMonitor({
  onDragMove(event) {
    if (contentWindowDrag.session.value?.type === 'pointer' || !element.value || event.operation.source?.type !== 'workbench-task' || event.operation.source.element?.ownerDocument !== element.value.ownerDocument)
      return
    const position = resolveWorkbenchDrop(event.to ?? event.operation.position.current, element.value.getBoundingClientRect())
    if (position)
      dropPosition.value = { paneId: props.pane.id, position }
    else if (dropPosition.value?.paneId === props.pane.id)
      dropPosition.value = null
  },
})
const drop = computed(() => dropPosition.value?.paneId === props.pane.id ? dropPosition.value : null)
</script>

<template>
  <section ref="element" v-content-window-drop="{ kind: 'task', paneId: pane.id }" class="workbench-pane relative flex flex-col min-w-0 min-h-0 h-full overflow-hidden bg-canvas" :class="{ 'is-focused': focused }" :data-pane-id="pane.id" data-theme-surface="layout" tabindex="-1" @focusin="controller.activate(pane.id)" @pointerdown="controller.activate(pane.id)">
    <WorkbenchMountPoint target="workbench.pane" :instance-id="pane.id">
      <WorkbenchSurface v-for="id in viewIds" :key="id" :view-id="id" :preparing="id !== pane.view" />
      <WorkbenchSlot v-if="!pane.view" target="workbench.pane.empty" class="workbench-pane__empty-slot">
        <div class="workbench-pane__empty m-auto p-[24px] text-center text-[12px] text-muted">
          <p>{{ labels.empty }}</p>
          <button type="button" @click="controller.commands.execute('task.new', { source: 'menu' })">
            {{ labels.newTask }}
          </button>
        </div>
      </WorkbenchSlot>
    </WorkbenchMountPoint>
    <WorkbenchNavigationStatus v-if="pending" :key="pending.view.id" :entry="pending" />
    <div v-if="drop" class="workbench-pane__drop absolute inset-0 z-10 pointer-events-none" :class="drop.position" :data-drop-position="drop.position" :style="drop.ratio === undefined ? undefined : { '--drop-divider': `${drop.ratio * 100}%` }" />
  </section>
</template>

<style scoped lang="scss">
.workbench-pane.is-focused { box-shadow: inset 0 2px var(--buddy-accent-solid); }
.workbench-pane__empty-slot { width: 100%; margin: auto; }
.workbench-pane__empty button { background: var(--buddy-state-hover); color: var(--buddy-text-primary); border: 1px solid var(--buddy-border-subtle); border-radius: 6px; padding: 8px 14px; cursor: pointer; }
.workbench-pane__drop {
  margin: 4px;
  border-radius: var(--buddy-radius-control);
  background: color-mix(in srgb, var(--buddy-accent-solid) 12%, transparent);
}
.workbench-pane__drop.left { right: calc(100% - var(--drop-divider, 50%)); }
.workbench-pane__drop.right { left: var(--drop-divider, 50%); }
.workbench-pane__drop.up { bottom: calc(100% - var(--drop-divider, 50%)); }
.workbench-pane__drop.down { top: var(--drop-divider, 50%); }
</style>
