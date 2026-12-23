<script setup lang="ts">
import type { BrowserSiteData, BrowserSiteDataQuery } from '@buddy-shared/browser/browserData'
import type { DesktopBrowserState } from '@buddy-shared/browser/browserDesktopApi'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { NButton, NScrollbar, useMessage } from 'naive-ui'
import { computed, onMounted, shallowRef, useTemplateRef, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { useTaskEnvironment } from '@/modules/tasks/taskContext'
import { desktopRouteLocations } from '@/shared/navigation/desktopRoutes'
import DesktopBrowserSiteClear from '@/shared/ui/browser/DesktopBrowserSiteClear.vue'
import DesktopBrowserSiteRules from './DesktopBrowserSiteRules.vue'

const props = defineProps<{ state: DesktopBrowserState, language: BuddyLocale, securityLabel: string }>()
const emit = defineEmits<{ close: [] }>()
const { browser } = useTaskEnvironment()
const { t } = useBuddyI18n(() => props.language)
const router = useRouter()
const message = useMessage()
async function revokeCertificate() {
  const { sessionId, pageId, certificate } = props.state
  if (certificate?.status !== 'trusted')
    return
  if (!await browser.respondToCertificate({ sessionId, pageId, id: certificate.id, action: 'revoke' }).catch(() => false))
    message.warning(t('desktop.context.browserCertificateChanged'))
}
const panel = useTemplateRef<HTMLElement>('panel')
const target = computed<Extract<BrowserSiteDataQuery, { kind: 'page' }> | null>(() => {
  const { sessionId, pageId, profileMode, security, error, pendingUrl, status } = props.state
  if (profileMode !== 'default' || pendingUrl || error || status !== 'ready' || security.kind === 'certificate-error'
    || !security.origin || !/^https?:\/\//.test(security.origin)) {
    return null
  }
  return { kind: 'page', sessionId, pageId, origin: security.origin }
})
const host = computed(() => target.value ? new URL(target.value.origin).hostname : '')
const https = computed(() => target.value?.origin.startsWith('https://'))
const sites = shallowRef<BrowserSiteData[] | null>()
const hostCookies = computed(() => sites.value?.find(item => item.host === host.value)?.hostCookies ?? 0)
const sharedCookies = computed(() => sites.value?.reduce((total, item) => total + item.domainCookies, 0) ?? 0)
const accounts = shallowRef<number | null>()
const accountLabel = computed(() => {
  if (accounts.value === undefined)
    return t('desktop.browser.calculating')
  return accounts.value === null ? t('desktop.browser.sitePasswordsUnavailable') : t('desktop.browser.sitePasswordCount', { count: accounts.value })
})
const confirming = shallowRef(false)
const busy = shallowRef(false)
const refresh = shallowRef(0)

watch([() => target.value?.sessionId, () => target.value?.pageId, () => target.value?.origin, refresh], (_, __, onCleanup) => {
  const page = target.value
  sites.value = undefined
  accounts.value = undefined
  if (!page)
    return
  let active = true
  onCleanup(() => active = false)
  void browser.listSiteData(page).then((data) => {
    if (active)
      sites.value = data
  }).catch(() => {
    if (active)
      sites.value = null
  })
  if (https.value) {
    void browser.passwords.list(page.origin).then((items) => {
      if (active)
        accounts.value = items.length
    }).catch(() => {
      if (active)
        accounts.value = null
    })
  }
}, { immediate: true })

function openSettings(passwords = false) {
  const page = target.value
  if (!page || (passwords && !https.value))
    return
  const query = passwords ? { passwords: '1', origin: page.origin } : undefined
  emit('close')
  void router.push({ ...desktopRouteLocations.settings('browser'), query })
}

onMounted(() => panel.value?.focus({ preventScroll: true }))
</script>

<template>
  <section
    ref="panel" role="dialog" tabindex="-1" :aria-label="t('desktop.browser.siteInfo')" data-testid="browser-site-info"
    class="w-[min(22rem,calc(100vw_-_3rem))] text-[0.8rem] text-fg leading-relaxed outline-none"
    @keydown.esc.stop.prevent="emit('close')"
  >
    <NScrollbar style="max-height: min(34rem, 75vh)" content-class="grid gap-3 pr-2">
      <DesktopBrowserSiteClear
        v-if="confirming && target" v-model:busy="busy" :target="target" :language="language" :browser="browser"
        @close="confirming = false" @refresh="refresh++"
      />
      <template v-else>
        <header class="grid min-w-0 gap-1">
          <strong class="break-all text-strong" dir="ltr">{{ !state.pendingUrl && state.security.origin ? state.security.origin : t('desktop.browser.siteInfo') }}</strong>
          <span>{{ t('desktop.browser.siteConnection') }} · {{ securityLabel }}</span>
          <span>{{ t('desktop.browser.zoom') }} · {{ Math.round(state.zoomFactor * 100) }}%</span>
        </header>
        <section v-if="state.certificate && !state.pendingUrl" class="grid min-w-0 gap-1 border-t border-t-solid border-border pt-2">
          <strong class="text-warning">{{ state.certificate.info.error }}</strong>
          <span>{{ t('desktop.approval.browser.fingerprint') }}</span>
          <bdi dir="ltr" class="break-all font-mono">{{ state.certificate.info.fingerprint }}</bdi>
          <NButton v-if="state.certificate.status === 'trusted'" size="small" class="justify-self-start" data-testid="browser-certificate-revoke" @click="revokeCertificate">
            {{ t('desktop.context.browserCertificateRevoke') }}
          </NButton>
        </section>
        <section class="grid gap-1 border-t border-t-solid border-border pt-2">
          <strong>{{ t('desktop.browser.siteDevices') }}</strong>
          <p class="m-0 text-muted">
            {{ t('desktop.browser.siteDevicesDenied') }}
          </p>
        </section>
        <p v-if="state.profileMode === 'incognito'" class="m-0 text-muted">
          {{ t('desktop.browser.sitePrivate') }}
        </p>
        <template v-if="target">
          <section class="grid min-w-0 gap-1 border-t border-t-solid border-border pt-2">
            <strong>{{ t('desktop.browser.siteData') }}</strong>
            <span v-if="sites === undefined" role="status">{{ t('desktop.browser.calculating') }}</span>
            <div v-else-if="!sites" class="flex items-center justify-between gap-2">
              <span role="alert">{{ t('desktop.browser.siteUnavailable') }}</span>
              <NButton size="small" @click="refresh++">
                {{ t('desktop.browser.refreshData') }}
              </NButton>
            </div>
            <template v-else>
              <span>{{ t('desktop.browser.siteHostCookies', { count: hostCookies }) }}</span>
              <span v-if="sharedCookies">{{ t('desktop.browser.siteSharedCookies', { count: sharedCookies }) }}</span>
              <div class="flex flex-wrap items-center justify-between gap-2">
                <NButton size="small" @click="confirming = true">
                  {{ t('desktop.browser.siteClear') }}
                </NButton>
              </div>
            </template>
          </section>
          <section v-if="https" class="flex flex-wrap items-center justify-between gap-2 border-t border-t-solid border-border pt-2">
            <span class="text-muted">{{ accountLabel }}</span>
            <NButton text type="primary" size="small" @click="openSettings(true)">
              {{ t('desktop.browser.sitePasswords') }}
            </NButton>
          </section>
          <DesktopBrowserSiteRules :host="host" :language="language" @settings="openSettings()" />
        </template>
      </template>
    </NScrollbar>
  </section>
</template>
