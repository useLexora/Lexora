<script setup lang="ts">
import type { DesktopBrowserState } from '@buddy-electron/shared/desktopApi'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { DocumentDismiss20Regular } from '@vicons/fluent'
import { NButton } from 'naive-ui'
import { computed } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { desktopRouteLocations } from '@/shared/navigation/desktopRoutes'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'

const props = defineProps<{
  state: DesktopBrowserState | null
  initializationFailed: boolean
  tabLimitReached: boolean
  language: BuddyLocale
}>()
const emit = defineEmits<{ retry: [], manageTabs: [], certificate: [action: 'trust' | 'reject'] }>()
const { t } = useBuddyI18n(() => props.language)
const error = computed(() => props.initializationFailed ? null : props.state?.error)
const certificate = computed(() => {
  const value = props.state?.certificate
  if (!props.initializationFailed && !props.tabLimitReached && (value?.status === 'pending' || value?.status === 'blocked'))
    return value
  return undefined
})
const pending = computed(() => certificate.value?.status === 'pending')
const networkBlocked = computed(() => error.value?.reason === 'NETWORK_POLICY_BLOCKED')
const description = computed(() => {
  if (props.tabLimitReached)
    return t('desktop.context.browserTabLimit')
  if (props.initializationFailed)
    return t('desktop.context.browserLoadFailed')
  if (pending.value)
    return t('desktop.approval.browser.certificateRisk')
  switch (error.value?.code) {
    case 'BROWSER_SESSION_LIMIT_REACHED':
      return t('desktop.context.browserTabLimit')
    case 'BROWSER_CERTIFICATE_ERROR':
      return t('desktop.context.browserCertificateFailed')
    case 'BROWSER_NAVIGATION_BLOCKED':
      if (error.value.reason === 'UNSUPPORTED_PROTOCOL')
        return t('desktop.context.browserUnsupportedLink')
      return t(networkBlocked.value ? 'desktop.context.browserNetworkBlocked' : 'desktop.context.browserNavigationBlocked')
    case 'BROWSER_PERMISSION_DENIED':
      return t('desktop.context.browserPermissionDenied')
    case 'BROWSER_PAGE_CRASHED':
    case 'BROWSER_PAGE_UNRESPONSIVE':
      return t('desktop.context.browserPageUnavailable')
    default:
      return t('desktop.context.browserPageFailed')
  }
})
const failureCode = computed(() => certificate.value?.info.error ?? error.value?.message.match(/^(?:net::)?(ERR_[A-Z0-9_]+)\b/)?.[1] ?? error.value?.code)
</script>

<template>
  <div
    class="absolute inset-0 flex items-center justify-center overflow-auto bg-surface px-6 py-8 text-fg"
    data-testid="browser-load-error"
    role="alert"
  >
    <div class="w-full max-w-[28rem] min-w-0 whitespace-normal">
      <DesktopIcon class="mb-5 text-muted" :size="40" :component="DocumentDismiss20Regular" aria-hidden="true" />
      <h2 class="m-0 mb-3 text-[20px] leading-normal font-600">
        {{ pending ? t('desktop.approval.browser.certificateTitle') : t('desktop.context.browserPageErrorTitle') }}
      </h2>
      <p class="m-0 text-[13px] leading-relaxed text-muted">
        {{ description }}
      </p>
      <bdi v-if="certificate" dir="ltr" class="mt-3 block break-all font-mono text-[13px]">{{ certificate.info.origin }}</bdi>
      <bdi v-if="networkBlocked && error?.blockedHost" dir="ltr" class="mt-2 block break-all font-mono text-[13px]">{{ error.blockedHost }}</bdi>
      <p v-if="failureCode" class="m-0 mt-3 break-all text-[12px] font-mono text-muted">
        {{ failureCode }}
      </p>
      <p v-if="certificate" class="m-0 mt-2 break-all text-[12px] text-muted">
        {{ t('desktop.approval.browser.fingerprint') }} · <bdi dir="ltr" class="font-mono">{{ certificate.info.fingerprint }}</bdi>
      </p>
      <div v-if="pending" class="mt-8 flex flex-wrap justify-end gap-2">
        <NButton type="primary" data-testid="browser-certificate-reject" @click="emit('certificate', 'reject')">
          {{ t('common.cancel') }}
        </NButton>
        <NButton secondary type="warning" data-testid="browser-certificate-trust" @click="emit('certificate', 'trust')">
          {{ t('desktop.approval.browser.trustCertificate') }}
        </NButton>
      </div>
      <div v-else class="mt-8 flex flex-wrap justify-end gap-2">
        <NButton v-if="networkBlocked && state?.controller === 'agent'" @click="$router.push(desktopRouteLocations.settings('browser'))">
          {{ t('desktop.context.browserReviewPermissions') }}
        </NButton>
        <NButton v-if="tabLimitReached || error?.code === 'BROWSER_SESSION_LIMIT_REACHED'" data-testid="browser-error-manage-tabs" @click="emit('manageTabs')">
          {{ t('desktop.context.manageBrowserTabs') }}
        </NButton>
        <NButton type="primary" @click="emit('retry')">
          {{ t('desktop.context.browserReload') }}
        </NButton>
      </div>
    </div>
  </div>
</template>
