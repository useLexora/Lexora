<script setup lang="ts">
import { computed } from 'vue'
import { contentWindows } from '@/platform/desktop/contentWindows'
import ContentWindowScope from '@/platform/desktop/ContentWindowScope.vue'
import { useWorkbench } from './workbenchContext'
import WorkbenchLayoutNode from './WorkbenchLayoutNode.vue'

const { controller, revision, resize } = useWorkbench()
const layouts = computed(() => {
  void revision.value
  return contentWindows.windows.value.flatMap((entry) => {
    const root = entry.kind === 'task' && controller.windowRoot(entry.id)
    return root ? [{ entry, root }] : []
  })
})
</script>

<template>
  <Teleport v-for="{ entry, root } in layouts" :key="entry.id" :to="entry.root">
    <ContentWindowScope :entry="entry">
      <div class="grid flex-1 min-w-0 min-h-0 grid-cols-1 grid-rows-1" data-workbench-workspace>
        <WorkbenchLayoutNode :node="root" />
      </div>
      <div v-if="resize.activeDocument.value === entry.root.ownerDocument" class="fixed inset-0 z-9999" :style="{ cursor: resize.cursor.value }" />
    </ContentWindowScope>
  </Teleport>
</template>
