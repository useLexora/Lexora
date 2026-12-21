<script setup lang="ts">
import { useDraggable } from '@dnd-kit/vue'
import { useTemplateRef } from 'vue'

const props = defineProps<{ tabId: string, movable: boolean }>()
const element = useTemplateRef<HTMLElement>('element')
useDraggable({ id: () => props.tabId, element, handle: () => element.value?.querySelector<HTMLButtonElement>('[role="tab"]'), disabled: () => !props.movable })
</script>

<template>
  <div ref="element" :data-resource-tab="tabId" :data-movable="movable || undefined">
    <slot />
  </div>
</template>
