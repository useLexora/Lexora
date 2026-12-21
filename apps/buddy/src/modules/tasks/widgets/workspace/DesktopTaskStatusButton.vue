<script setup lang="ts">
import { Pulse20Regular } from '@vicons/fluent'
import { NButton } from 'naive-ui'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'

defineProps<{ open?: boolean }>()
</script>

<template>
  <NButton class="buddy-icon-button" quaternary :theme-overrides="{ heightMedium: '2rem' }" :aria-expanded="open" data-testid="conversation-status-toggle">
    <template #icon>
      <DesktopIcon :class="{ 'text-accent-on-surface': open }" :component="Pulse20Regular" :size="18" />
    </template>
  </NButton>
</template>
