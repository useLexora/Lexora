<script setup lang="ts">
import type { DesktopBrowserApi } from '@buddy-electron/shared/desktopApi'
import type { BrowserDataSummary } from '@buddy-shared/browser/browserData'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { NButton } from 'naive-ui'
import { computed, onBeforeUnmount, onMounted, shallowRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { formatFileSize } from '@/shared/lib/formatFileSize'
import { desktopRouteLocations } from '@/shared/navigation/desktopRoutes'
import DesktopSettingRow from '../shared/DesktopSettingRow.vue'
import DesktopSettingsGroup from '../shared/DesktopSettingsGroup.vue'
import DesktopBrowserClearDataDialog from './DesktopBrowserClearDataDialog.vue'
import DesktopBrowserSiteDataDialog from './DesktopBrowserSiteDataDialog.vue'

const props = defineProps<{ language: BuddyLocale, browser: DesktopBrowserApi }>()
const { t } = useBuddyI18n(() => props.language)
const clearing = shallowRef(false)
const managing = shallowRef(false)
const loading = shallowRef(true)
const summary = shallowRef<BrowserDataSummary | null>(null)
const description = computed(() => {
  if (loading.value)
    return t('desktop.browser.calculating')
  if (!summary.value)
    return t('desktop.browser.summaryFailed')
  return [
    t('desktop.browser.cacheSize', { size: formatFileSize(summary.value.cacheBytes) }),
    t('desktop.browser.cookieSites', { count: summary.value.cookieSiteCount }),
  ].join(' · ')
})
let revision = 0
async function refresh() {
  const current = ++revision
  loading.value = true
  const result = await props.browser.getDataSummary().catch(() => null)
  if (revision === current) {
    summary.value = result
    loading.value = false
  }
}
onMounted(refresh)
onBeforeUnmount(() => {
  revision++
})
</script>

<template>
  <section class="grid gap-[0.8rem]">
    <h2 class="m-0 text-[0.92rem]">
      {{ t('desktop.browser.data') }}
    </h2>
    <DesktopSettingsGroup>
      <DesktopSettingRow v-slot="{ controlAttrs }" data-settings-target="browser.browsingData" :label="t('desktop.browser.dataSummary')" :description="description" toggle>
        <NButton size="small" :loading="loading" @click="refresh">
          {{ t('desktop.browser.refreshData') }}
        </NButton>
        <NButton size="small" :aria-describedby="controlAttrs['aria-describedby']" @click="clearing = true">
          {{ t('desktop.browser.clearData') }}
        </NButton>
      </DesktopSettingRow>
      <DesktopSettingRow data-settings-target="browser.siteData" :label="t('desktop.browser.siteList')" toggle>
        <NButton size="small" @click="managing = true">
          {{ t('desktop.browser.manageSites') }}
        </NButton>
      </DesktopSettingRow>
      <DesktopSettingRow data-settings-target="browser.diskUsage" :label="t('desktop.browser.diskUsage')" toggle>
        <NButton size="small" @click="$router.push(desktopRouteLocations.settings('storage'))">
          {{ t('desktop.settings.category.storage') }}
        </NButton>
      </DesktopSettingRow>
    </DesktopSettingsGroup>
    <DesktopBrowserSiteDataDialog v-if="managing" :language="language" :browser="browser" @refresh="refresh" @close="managing = false" />
    <DesktopBrowserClearDataDialog v-if="clearing" :language="language" :browser="browser" :summary="summary" :loading="loading" @refresh="refresh" @close="clearing = false" />
  </section>
</template>
