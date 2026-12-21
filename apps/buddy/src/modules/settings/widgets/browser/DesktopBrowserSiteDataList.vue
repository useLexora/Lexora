<script setup lang="ts">
import type { BrowserClearSiteDataInput, BrowserSiteData } from '@buddy-shared/browser/browserData'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { browserClearSiteDataInputSchema } from '@buddy-shared/browser/browserData'
import { NButton, NPagination, NScrollbar } from 'naive-ui'
import { computed, shallowRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'

const props = defineProps<{
  language: BuddyLocale
  sites: BrowserSiteData[]
  query: string
}>()
const emit = defineEmits<{ select: [input: BrowserClearSiteDataInput] }>()
const { t } = useBuddyI18n(() => props.language)
const page = shallowRef(1)
const pageSize = 50
const matches = computed(() => {
  const query = props.query.trim().toLowerCase()
  if (!query)
    return props.sites
  const url = URL.parse(query)
  if (url && /^https?:\/\/[^/?#@\\\s]+\/?$/.test(query)) {
    const input = { kind: 'origin', origin: url.origin }
    if (browserClearSiteDataInputSchema.safeParse(input).success) {
      const saved = props.sites.find(site => site.host === url.hostname)
      return [{ host: url.hostname, hostCookies: saved?.hostCookies ?? 0, domainCookies: saved?.domainCookies ?? 0, origins: [url.origin] }]
    }
  }
  return props.sites.filter(site => site.host.includes(query) || site.origins.some(origin => origin.includes(query)))
})
const visible = computed(() => matches.value.slice((page.value - 1) * pageSize, page.value * pageSize))
watch(matches, () => page.value = 1)
</script>

<template>
  <p v-if="!matches.length" class="m-0 py-6 text-center text-muted" role="status">
    {{ t(query.trim() ? 'desktop.browser.siteNotFound' : 'desktop.browser.siteListEmpty') }}
  </p>
  <NScrollbar v-else :key="page" style="max-height: min(55vh, 32rem)" container-class="overscroll-contain">
    <ul class="m-0 list-none p-0 pr-3" data-testid="browser-site-list">
      <li v-for="site in visible" :key="site.host" class="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-b-solid border-border py-2.5 last:border-b-0">
        <strong class="min-w-0 flex-1 break-all text-strong" :class="{ 'basis-full': site.origins.length || (site.hostCookies && site.domainCookies) }" dir="ltr">{{ site.host }}</strong>
        <div v-if="site.hostCookies" class="flex items-center justify-between gap-3 text-muted" :class="{ 'w-full': site.origins.length || (site.hostCookies && site.domainCookies) }">
          <span>{{ t('desktop.browser.siteHostCookies', { count: site.hostCookies }) }}</span>
          <NButton size="small" text type="primary" :aria-label="t('desktop.browser.siteClearCookies')" @click="emit('select', { kind: 'hostCookies', host: site.host })">
            {{ t('desktop.browser.siteClearAction') }}
          </NButton>
        </div>
        <div v-if="site.domainCookies" class="flex items-center justify-between gap-3 text-muted" :class="{ 'w-full': site.origins.length || (site.hostCookies && site.domainCookies) }">
          <span>{{ t('desktop.browser.siteDomainCookies', { count: site.domainCookies }) }}</span>
          <NButton size="small" text type="primary" :aria-label="t('desktop.browser.siteClearShared')" @click="emit('select', { kind: 'domainCookies', host: site.host })">
            {{ t('desktop.browser.siteClearAction') }}
          </NButton>
        </div>
        <div v-for="origin in site.origins" :key="origin" class="flex w-full items-center justify-between gap-3 text-muted">
          <span class="min-w-0 break-all" dir="ltr">{{ origin }}</span>
          <NButton size="small" text type="primary" :aria-label="t('desktop.browser.siteClear')" @click="emit('select', { kind: 'origin', origin })">
            {{ t('desktop.browser.siteClearAction') }}
          </NButton>
        </div>
      </li>
    </ul>
  </NScrollbar>
  <NPagination v-if="matches.length > pageSize" v-model:page="page" :page-size="pageSize" :item-count="matches.length" :page-slot="5" size="small" />
</template>
