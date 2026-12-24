<script setup lang="ts">
import type { DesktopBrowserApi } from '@buddy-electron/shared/desktopApi'
import type { BrowserPreferences } from '@buddy-shared/browser/browserPreferences'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { NButton, NSwitch, useMessage } from 'naive-ui'
import { computed, onMounted, shallowRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopSettingRow from '../shared/DesktopSettingRow.vue'
import DesktopSettingsGroup from '../shared/DesktopSettingsGroup.vue'

type DownloadSettings = Pick<BrowserPreferences, 'downloadDirectory' | 'askDownloadLocation' | 'notifyDownloadComplete'>
const props = defineProps<{
  browser: Pick<DesktopBrowserApi, 'downloadDirectory'>
  language: BuddyLocale
  value: DownloadSettings
  pending: boolean
  save: (patch: Partial<DownloadSettings>) => Promise<boolean>
}>()
const { t } = useBuddyI18n(() => props.language)
const message = useMessage()
const defaultFolder = shallowRef<string | null>(null)
const busy = shallowRef<'open' | 'select'>()
const disabled = computed(() => props.pending || !!busy.value)

onMounted(async () => {
  defaultFolder.value = await props.browser.downloadDirectory('default').catch(() => null)
})

async function directory(action: 'open' | 'select') {
  if (disabled.value)
    return
  busy.value = action
  try {
    const path = await props.browser.downloadDirectory(action)
    if (action === 'select' && path && path !== props.value.downloadDirectory)
      await props.save({ downloadDirectory: path })
  }
  catch {
    message.error(t('desktop.browser.downloadDirectoryFailed'))
  }
  finally {
    busy.value = undefined
  }
}
</script>

<template>
  <section class="grid gap-[0.8rem]" data-testid="browser-download-settings">
    <h2 class="m-0 text-[0.92rem]">
      {{ t('desktop.browser.downloads') }}
    </h2>
    <DesktopSettingsGroup>
      <DesktopSettingRow data-settings-target="browser.downloadDirectory" :label="t('desktop.browser.downloadDirectory')" toggle>
        <template #hint>
          <bdi class="break-all text-[0.72rem] leading-[1.6] text-muted">{{ value.downloadDirectory || defaultFolder || t('desktop.browser.downloadDefault') }}</bdi>
        </template>
        <template #labelExtra>
          <NButton v-if="value.downloadDirectory" text size="tiny" :disabled="disabled" @click="save({ downloadDirectory: '' })">
            {{ t('desktop.browser.downloadReset') }}
          </NButton>
        </template>
        <template #default="{ labelId }">
          <NButton :aria-describedby="labelId" size="small" :disabled="disabled" :loading="busy === 'open'" @click="directory('open')">
            {{ t('desktop.browser.downloadOpen') }}
          </NButton>
          <NButton :aria-describedby="labelId" size="small" :disabled="disabled" :loading="busy === 'select'" @click="directory('select')">
            {{ t('desktop.browser.downloadSelect') }}
          </NButton>
        </template>
      </DesktopSettingRow>
      <DesktopSettingRow v-slot="{ controlAttrs }" data-settings-target="browser.askDownloadLocation" :label="t('desktop.browser.askDownloadLocation')" :description="value.askDownloadLocation ? undefined : t('desktop.browser.downloadAutomatic')" toggle>
        <NSwitch v-bind="controlAttrs" :round="false" :value="value.askDownloadLocation" :disabled="disabled" :aria-disabled="disabled" @update:value="save({ askDownloadLocation: $event })" />
      </DesktopSettingRow>
      <DesktopSettingRow v-slot="{ controlAttrs }" data-settings-target="browser.notifyDownloadComplete" :label="t('desktop.browser.notifyDownloadComplete')" toggle>
        <NSwitch v-bind="controlAttrs" :round="false" :value="value.notifyDownloadComplete" :disabled="disabled" :aria-disabled="disabled" @update:value="save({ notifyDownloadComplete: $event })" />
      </DesktopSettingRow>
    </DesktopSettingsGroup>
  </section>
</template>
