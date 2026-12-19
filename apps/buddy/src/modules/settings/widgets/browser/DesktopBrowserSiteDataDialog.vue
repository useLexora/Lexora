<script setup lang="ts">
import type { BrowserClearSiteDataInput, BrowserSiteData } from '@buddy-shared/browser/browserData'
import type { DesktopBrowserApi } from '@buddy-shared/browser/browserDesktopApi'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { ArrowClockwise20Regular } from '@vicons/fluent'
import { NButton, NInput, NModal, NTooltip } from 'naive-ui'
import { computed, shallowRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopBrowserSiteClear from '@/shared/ui/browser/DesktopBrowserSiteClear.vue'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import DesktopBrowserSiteDataList from './DesktopBrowserSiteDataList.vue'

const props = defineProps<{
  language: BuddyLocale
  browser: Pick<DesktopBrowserApi, 'listSiteData' | 'clearSiteData'>
}>()
const emit = defineEmits<{ close: [], refresh: [] }>()
const { t } = useBuddyI18n(() => props.language)
const query = shallowRef('')
const sites = shallowRef<BrowserSiteData[]>()
const loading = shallowRef(false)
const busy = shallowRef(false)
const refresh = shallowRef(0)
const target = shallowRef<BrowserClearSiteDataInput>()
const title = computed(() => {
  if (target.value?.kind === 'domainCookies')
    return t('desktop.browser.siteClearShared')
  if (target.value?.kind === 'hostCookies')
    return t('desktop.browser.siteClearCookies')
  return t(target.value ? 'desktop.browser.siteClear' : 'desktop.browser.manageSites')
})
watch(refresh, async (_, __, onCleanup) => {
  let active = true
  onCleanup(() => active = false)
  loading.value = true
  sites.value = undefined
  try {
    const data = await props.browser.listSiteData({ kind: 'all' })
    if (active)
      sites.value = data
  }
  catch {
    if (active)
      sites.value = undefined
  }
  finally {
    if (active)
      loading.value = false
  }
}, { immediate: true })

function refreshData() {
  refresh.value++
  emit('refresh')
}
</script>

<template>
  <NModal
    show preset="card" :title="title"
    :style="{ width: 'min(580px, calc(100vw - 32px))' }" :mask-closable="!busy" :close-on-esc="!busy" :closable="!busy"
    @update:show="value => !value && !busy && emit('close')"
  >
    <DesktopBrowserSiteClear
      v-if="target" v-model:busy="busy" :target="target" :language="language" :browser="browser"
      @close="target = undefined" @refresh="refreshData"
    />
    <section v-else class="grid min-w-0 gap-3 text-[0.8rem] leading-relaxed">
      <div class="flex items-center gap-2">
        <NInput v-model:value="query" clearable :placeholder="t('desktop.browser.siteSearch')" :input-props="{ 'aria-label': t('desktop.browser.siteSearch') }" />
        <NTooltip>
          <template #trigger>
            <NButton quaternary class="buddy-icon-button" :aria-label="t('desktop.browser.refreshData')" :loading="loading" @click="refresh++">
              <DesktopIcon :component="ArrowClockwise20Regular" />
            </NButton>
          </template>
          {{ t('desktop.browser.refreshData') }}
        </NTooltip>
      </div>
      <p v-if="loading" class="m-0 text-muted" role="status">
        {{ t('desktop.browser.calculating') }}
      </p>
      <p v-else-if="!sites" class="m-0 text-danger" role="alert">
        {{ t('desktop.browser.siteUnavailable') }}
      </p>
      <DesktopBrowserSiteDataList v-else :language="language" :sites="sites" :query="query" @select="target = $event" />
    </section>
  </NModal>
</template>
