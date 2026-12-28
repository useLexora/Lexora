<script setup lang="ts">
import { useMessage } from 'naive-ui'
import { useRouter } from 'vue-router'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { DesktopImageSettings } from '@/modules/images/ui'
import { useModelProviders } from '@/modules/models'
import { DesktopModelSnapshotStatus, DesktopModelsSettings } from '@/modules/models/ui'
import DesktopSettingsModuleLayout from '@/modules/settings/layouts/DesktopSettingsModuleLayout.vue'
import { useSettingsContext } from '@/modules/settings/settingsContext'
import { useSettingMutation } from '@/modules/settings/state/useSettingMutation'
import { desktopRouteLocations } from '@/shared/navigation/desktopRoutes'

const router = useRouter()
const providerSettings = useModelProviders()
const { applicationSettings: { config, language, updateSettings } } = useSettingsContext()
const { t } = useBuddyI18n(language)
const message = useMessage()
const { pending, save } = useSettingMutation<'modelSnapshotAutoSync'>(updateSettings, () => message.error(t('desktop.settings.saveFailed')))

function updateAutoSync(modelSnapshotAutoSync: boolean) {
  return save('modelSnapshotAutoSync', { runtime: { modelSnapshotAutoSync } })
}
</script>

<template>
  <DesktopSettingsModuleLayout :loading="providerSettings.isLoadingModelCatalog.value">
    <DesktopModelsSettings
      :provider-settings="providerSettings"
      @manage-provider="router.push(desktopRouteLocations.provider($event))"
    />
    <DesktopModelSnapshotStatus
      :language="language"
      :auto-sync="config?.runtime.modelSnapshotAutoSync"
      :saving="pending.has('modelSnapshotAutoSync')"
      :refreshing="providerSettings.isRefreshingModelSnapshot.value"
      :snapshot="providerSettings.modelSnapshot.value"
      @update:auto-sync="updateAutoSync"
      @open-directory="providerSettings.openModelSnapshotDirectory"
      @refresh="providerSettings.refreshModelSnapshot"
    />
    <DesktopImageSettings :language="language" />
  </DesktopSettingsModuleLayout>
</template>
