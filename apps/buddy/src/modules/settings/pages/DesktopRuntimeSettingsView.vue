<script setup lang="ts">
import { OPERATING_SYSTEM } from '@buddy-shared/platform/identifiers'
import DesktopSettingsModuleLayout from '@/modules/settings/layouts/DesktopSettingsModuleLayout.vue'
import { useSettingsContext } from '@/modules/settings/settingsContext'
import DesktopRuntimeSettings from '@/modules/settings/widgets/runtime/DesktopRuntimeSettings.vue'

import DesktopWslWorkspaceSettings from '@/modules/settings/widgets/runtime/DesktopWslWorkspaceSettings.vue'

const { applicationSettings, appInfo } = useSettingsContext()
const { config, settingsError, language, updateSettings } = applicationSettings
</script>

<template>
  <DesktopSettingsModuleLayout>
    <DesktopRuntimeSettings
      :config="config"
      :error="settingsError"
      :language="language"
      :update-settings="updateSettings"
    />
    <DesktopWslWorkspaceSettings v-if="appInfo?.platform === OPERATING_SYSTEM.Windows" :language="language" />
  </DesktopSettingsModuleLayout>
</template>
