<script setup lang="ts">
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { CUSTOM_APP_ICON_LIMIT } from '@buddy-electron/shared/desktopAppIcon'
import { NButton } from 'naive-ui'
import { shallowRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { useSettingsContext } from '../../settingsContext'
import { useDesktopAppIcon } from '../../state/useDesktopAppIcon'
import DesktopSettingRow from '../shared/DesktopSettingRow.vue'
import DesktopSettingsGroup from '../shared/DesktopSettingsGroup.vue'
import DesktopAppIconPicker from './DesktopAppIconPicker.vue'
import DesktopAppIconRestart from './DesktopAppIconRestart.vue'

const props = defineProps<{ language: BuddyLocale }>()
const { t } = useBuddyI18n(() => props.language)
const { appInfo } = useSettingsContext()
const { snapshot, busy, error, load, select, upload, remove } = useDesktopAppIcon()
const restartPreview = shallowRef<string | null>(null)

function confirmRestart() {
  const current = snapshot.value
  restartPreview.value = current?.icons.find(icon => icon.id === current.selected)?.preview ?? null
}
</script>

<template>
  <DesktopSettingsGroup data-testid="app-icon-settings" @dragover.prevent.stop @drop.prevent.stop="upload($event.dataTransfer?.files)">
    <DesktopSettingRow
      class="app-icon-row" :label="t('desktop.settings.appIcon')" :description="t('desktop.settings.appIcon.description')"
      :error="error ? t(`desktop.settings.appIcon.${error}`, { limit: CUSTOM_APP_ICON_LIMIT }) : null"
    >
      <template #labelExtra>
        <div class="ml-auto flex items-center gap-4">
          <NButton text type="primary" size="small" :disabled="busy || !snapshot || (snapshot.selected === 'default' && !snapshot.warning)" @click="select('default')">
            {{ t('desktop.settings.appIcon.reset') }}
          </NButton>
          <NButton type="primary" size="small" :disabled="busy || !snapshot?.restartRequired" @click="confirmRestart">
            {{ t('desktop.settings.appIcon.apply') }}
          </NButton>
        </div>
      </template>
      <template #default="{ controlAttrs }">
        <DesktopAppIconPicker
          v-if="snapshot" v-bind="controlAttrs" :language="language" :snapshot="snapshot" :busy="busy"
          @select="select" @upload="upload" @remove="remove"
        />
        <NButton v-else-if="error" class="justify-self-start" size="small" @click="load">
          {{ t('desktop.settings.appIcon.retry') }}
        </NButton>
        <small v-if="snapshot?.warning" role="status" class="text-xs text-muted">{{ t(`desktop.settings.appIcon.${snapshot.warning}`) }}</small>
      </template>
    </DesktopSettingRow>
  </DesktopSettingsGroup>
  <DesktopAppIconRestart v-model="restartPreview" :language="language" :app-info="appInfo" />
</template>

<style scoped lang="scss">
.app-icon-row {
  grid-template-columns: minmax(0, 1fr);
  gap: 0.75rem;
}
</style>
