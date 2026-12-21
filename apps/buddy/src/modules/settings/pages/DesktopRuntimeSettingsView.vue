<script setup lang="ts">
import { onMounted } from 'vue'
import DesktopSettingsModuleLayout from '@/modules/settings/layouts/DesktopSettingsModuleLayout.vue'
import { useSettingsContext } from '@/modules/settings/settingsContext'
import DesktopRuntimeSettings from '@/modules/settings/widgets/runtime/DesktopRuntimeSettings.vue'

const { applicationSettings, providerSettings } = useSettingsContext()
const { config, settingsError, language, updateSettings } = applicationSettings

function ensureModelCatalog() {
  if (providerSettings.isLoadingModelCatalog.value)
    return
  // Populated catalogs short-circuit inside the store; avoid a request on every visit.
  if (providerSettings.providers.value.length > 0 && providerSettings.registeredModels.value.length > 0)
    return
  void providerSettings.loadModelCatalog()
}

ensureModelCatalog()
onMounted(ensureModelCatalog)
</script>

<template>
  <DesktopSettingsModuleLayout>
    <DesktopRuntimeSettings
      :config="config"
      :error="settingsError"
      :language="language"
      :provider-settings="providerSettings"
      :update-settings="updateSettings"
    />
  </DesktopSettingsModuleLayout>
</template>
