<script setup lang="ts">
import DesktopTaskMarkSwatch from './DesktopTaskMarkSwatch.vue'

defineProps<{ label: string }>()
</script>

<template>
  <span class="desktop-task-unread-indicator" role="img" :aria-label="label">
    <DesktopTaskMarkSwatch color="var(--buddy-accent-solid)" compact />
  </span>
</template>

<style scoped>
.desktop-task-unread-indicator {
  position: absolute;
  inset-inline-start: 0;
  inset-block-start: 50%;
  display: flex;
  transform: translateY(-50%);
  pointer-events: none;
}
</style>
