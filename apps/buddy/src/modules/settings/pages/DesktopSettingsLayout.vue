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
