<script setup lang="ts">
import { NBadge, NButton } from 'naive-ui'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import BuddyIcon from './BuddyIcon.vue'

defineProps<{ count?: number, label?: string, expanded?: boolean, disabled?: boolean }>()
</script>

<template>
  <NBadge class="buddy-partner-badge" :show="!!count" :value="`+${count ?? 0}`" color="var(--buddy-accent-solid)" :theme-overrides="{ fontSize: '10px' }">
    <NButton class="buddy-icon-button" quaternary :theme-overrides="{ heightMedium: '2rem' }" :aria-label="label" :aria-expanded="expanded" :disabled="disabled" data-testid="conversation-buddy-toggle">
      <template #icon>
        <DesktopIcon :size="18" :class="{ 'text-accent-on-surface': count }">
          <BuddyIcon variant="toolbar" />
        </DesktopIcon>
      </template>
    </NButton>
  </NBadge>
</template>

<style scoped lang="scss">
.buddy-partner-badge :deep(.n-badge-sup) {
  top: auto;
  right: 0;
  bottom: 0;
  left: auto;
  box-sizing: border-box;
  justify-content: center;
  height: 14px;
  min-width: 16px;
  padding: 0 3px;
  line-height: 14px;
  transform: translate(0, -10%);
}
</style>
