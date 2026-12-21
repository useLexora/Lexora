<script setup lang="ts">
import { MoreHorizontal20Regular } from '@vicons/fluent'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
</script>

<template>
  <button aria-haspopup="menu" class="workbench-pane-actions grid place-items-center w-8 h-8 border-0 rounded-icon text-fg bg-transparent cursor-pointer hover:bg-hover ui-focus-ring" type="button" data-testid="pane-layout-menu">
    <DesktopIcon :component="MoreHorizontal20Regular" />
  </button>
</template>
