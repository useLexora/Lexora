<script setup lang="ts">
import { useElementSize } from '@vueuse/core'
import { computed, useTemplateRef } from 'vue'

const pane = useTemplateRef<HTMLElement>('pane')
const { height: measuredHeight } = useElementSize(pane)
// A hidden pane reports zero. Shrinking the composer would clamp the transcript on reveal.
const height = computed<number>(previous => measuredHeight.value || previous || pane.value?.clientHeight || 0)
</script>

<template>
  <div ref="pane" class="desktop-task-editor flex flex-1 min-w-0 min-h-0 flex-col" :class="{ 'is-short': height <= 620, 'is-tiny': height <= 340 }">
    <slot :height="height" />
  </div>
</template>

<style scoped lang="scss">
.desktop-task-editor {
  contain: size layout style;
  container: task-pane / inline-size;
  &.is-short { --task-pane-short: 1; }
  &.is-tiny { --task-pane-tiny: 1; }
}
</style>
