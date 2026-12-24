<script setup lang="ts">
import { RouterView } from 'vue-router'
import DesktopSettingsSidebar from '@/modules/settings/widgets/navigation/DesktopSettingsSidebar.vue'
import { useDesktopUi } from '@/shared/ui/desktopUiContext'
import WorkbenchLayout from '@/workbench/browser/layout/WorkbenchLayout.vue'

const { language, appSidebarCollapsed } = useDesktopUi()
</script>

<template>
  <WorkbenchLayout :language="language">
    <template #sidebar>
      <DesktopSettingsSidebar
        :app-sidebar-collapsed="appSidebarCollapsed"
        :language="language"
      />
    </template>
    <template #workspace>
      <RouterView />
    </template>
  </WorkbenchLayout>
</template>

<style>
.desktop-settings-page .settings-search-highlight {
  animation: settings-search-highlight-fade 1.6s ease-out;
}

@keyframes settings-search-highlight-fade {
  0%, 60% {
    background-color: var(--buddy-accent-surface-subtle);
    box-shadow: inset 3px 0 0 var(--buddy-focus-ring);
  }
}

@media (prefers-reduced-motion: reduce) {
  .desktop-settings-page .settings-search-highlight {
    background-color: var(--buddy-accent-surface-subtle);
    box-shadow: inset 3px 0 0 var(--buddy-focus-ring);
    animation: none;
  }
}
</style>
