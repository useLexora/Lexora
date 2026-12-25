<script setup lang="ts">
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { CUSTOM_APP_ICON_LIMIT } from '@buddy-electron/shared/desktopAppIcon'
import { NButton, NModal } from 'naive-ui'
import { computed, shallowRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { useSettingsContext } from '../../settingsContext'
import { useDesktopAppIcon } from '../../state/useDesktopAppIcon'
import DesktopSettingRow from '../shared/DesktopSettingRow.vue'
import DesktopSettingsGroup from '../shared/DesktopSettingsGroup.vue'
import DesktopAppIconPicker from './DesktopAppIconPicker.vue'

const props = defineProps<{ language: BuddyLocale }>()
const { t } = useBuddyI18n(() => props.language)
const { appInfo } = useSettingsContext()
const { snapshot, busy, error, load, select, upload, remove, restart } = useDesktopAppIcon()
const confirmingRestart = shallowRef(false)
const refreshHint = computed(() => {
  const info = appInfo.value
  if (!info?.isPackaged || info.runtimeProfile !== 'stable')
    return ''
  return t(`desktop.settings.appIcon.refresh.${info.platform}`)
})
const selected = computed(() => snapshot.value?.icons.find(icon => icon.id === snapshot.value?.selected))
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
          <NButton type="primary" size="small" :disabled="busy || !snapshot?.restartRequired" @click="confirmingRestart = true">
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
  <NModal
    v-if="snapshot?.restartRequired" v-model:show="confirmingRestart" preset="dialog" :show-icon="false"
    :title="t('desktop.settings.appIcon.restartTitle')" :aria-label="t('desktop.settings.appIcon.restartTitle')"
    :negative-text="t('desktop.settings.appIcon.later')" :positive-text="t('desktop.settings.appIcon.restartApp')"
    :loading="busy" :closable="!busy" :mask-closable="!busy" :close-on-esc="!busy" @positive-click="restart"
  >
    <div class="flex items-center gap-3">
      <img v-if="selected?.preview" class="size-11 shrink-0 rounded-[18%]" :src="selected.preview" alt="" draggable="false">
      <div class="grid min-w-0 gap-0.5">
        <span>{{ t('desktop.settings.appIcon.restartDescription') }}</span>
        <span>{{ t('desktop.settings.appIcon.restartScope') }}</span>
      </div>
    </div>
    <p v-if="refreshHint" class="mb-0 mt-3 text-xs text-muted leading-5">
      {{ refreshHint }}
    </p>
  </NModal>
</template>

<style scoped lang="scss">
.app-icon-row {
  grid-template-columns: minmax(0, 1fr);
  gap: 0.75rem;
}
</style>
