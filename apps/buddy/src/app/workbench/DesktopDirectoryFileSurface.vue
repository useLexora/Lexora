<script setup lang="ts">
import type { DesktopShellBindings } from '../shell/desktopShellBindings'
import type { TaskContextTab } from '@/modules/tasks'
import { computed, watch } from 'vue'
import DesktopFileLoading from '@/shared/ui/loading/DesktopFileLoading.vue'
import { useWorkbench } from '@/workbench/browser/workbenchContext'
import WorkbenchSurface from '@/workbench/browser/WorkbenchSurface.vue'

const props = defineProps<{ bindings: DesktopShellBindings, tab: Extract<TaskContextTab, { kind: 'files' }>, wrap: boolean, visible: boolean }>()
const emit = defineEmits<{ updateWrap: [value: boolean] }>()
const { controller, labels, revision } = useWorkbench()
const view = computed(() => {
  void revision.value
  return props.bindings.workbench.fileView(props.tab.target, props.tab.id)
})
watch(() => props.tab.target, (target) => {
  if (target.path)
    void props.bindings.workbench.openFile({ ...target }, props.tab.id)
}, { immediate: true })
watch([() => view.value?.id, () => props.tab.selection], ([id, selection]) => {
  const current = view.value
  if (id && current && selection) {
    const preview = selection.preview && (current.state.mode === undefined || current.state.mode === 'preview')
    const mode = preview ? current.state.mode : current.state.mode === 'edit' ? 'edit' : 'source'
    controller.updateView(id, { state: { ...current.state, mode, fileSelection: { ...selection } } })
    props.bindings.resources.consumeFileSelection(props.tab.id)
  }
}, { immediate: true })
watch(() => view.value?.id, (id) => {
  if (id && props.bindings.resources.focusedTab.value?.id === props.tab.id && controller.context.values['focus.area'] === 'context')
    controller.focus(id)
})
watch([() => view.value?.id, () => props.wrap], () => {
  const current = view.value
  if (current && current.state.wrap !== props.wrap)
    controller.updateView(current.id, { state: { ...current.state, wrap: props.wrap } })
}, { immediate: true })
watch(() => view.value?.state.wrap, (value) => {
  if (typeof value === 'boolean' && value !== props.wrap)
    emit('updateWrap', value)
})
</script>

<template>
  <WorkbenchSurface v-if="view" :view-id="view.id" :visible="visible" />
  <DesktopFileLoading v-else :key="tab.target.path" :loading="true" :label="labels.loading" />
</template>
