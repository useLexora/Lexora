<script setup lang="ts">
import { useRouter } from 'vue-router'
import { DesktopImageSettings } from '@/modules/images/ui'
import { useModelProviders } from '@/modules/models'
import { DesktopModelsSettings } from '@/modules/models/ui'
import DesktopSettingsModuleLayout from '@/modules/settings/layouts/DesktopSettingsModuleLayout.vue'
import { desktopRouteLocations } from '@/shared/navigation/desktopRoutes'

const router = useRouter()
const providerSettings = useModelProviders()
</script>

<template>
  <DesktopSettingsModuleLayout :loading="providerSettings.isLoadingModelCatalog.value">
    <DesktopModelsSettings
      :provider-settings="providerSettings"
      @manage-provider="router.push(desktopRouteLocations.provider($event))"
    />
    <DesktopImageSettings :language="providerSettings.language.value" />
  </DesktopSettingsModuleLayout>
</template>
