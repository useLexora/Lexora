<script setup lang="ts">
import type { DesktopUpdateDeliveryState, DesktopUpdateInstallation } from '@buddy-electron/shared/desktopUpdates'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { NAlert, NProgress } from 'naive-ui'
import { computed } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { formatFileSize } from '@/shared/lib/formatFileSize'
import { describeInstallationFailure } from '../model/updateFeedback'

const props = defineProps<{
  delivery?: DesktopUpdateDeliveryState
  version: string
  language: BuddyLocale
  checking: boolean
  installationFailure?: DesktopUpdateInstallation
}>()
const { t } = useBuddyI18n(() => props.language)
const current = computed(() => props.delivery?.version === props.version ? props.delivery : undefined)
const downloading = computed(() => current.value?.status === 'downloading')
const failureDescription = computed(() => {
  const kind = current.value?.failure ?? 'download'
  const keys = { download: 'desktop.update.downloadFailureDescription', verification: 'desktop.update.verificationFailureDescription', storage: 'desktop.update.storageFailureDescription', timeout: 'desktop.update.timeoutFailureDescription' } as const
  return t(keys[kind])
})
const installationDescription = computed(() => props.installationFailure && current.value?.status !== 'installing'
  ? describeInstallationFailure(props.installationFailure, props.language, 'dialog', current.value)
  : '')
const description = computed(() => {
  if (props.delivery?.reason === 'metadata-required')
    return t(props.checking ? 'desktop.update.checkingPackage' : 'desktop.update.packageInfoRequired')
  const state = current.value
  if (!state || state.mode === 'release' || state.status === 'idle')
    return t('desktop.update.releaseFallback')
  if (state.status === 'error')
    return failureDescription.value
  if (state.status === 'verifying')
    return t('desktop.update.verifyingDescription')
  if (state.status === 'installing')
    return t(state.reason === 'system-package' ? 'desktop.update.linuxInstallingDescription' : 'desktop.update.installingDescription')
  if (state.status === 'downloading')
    return state.totalBytes ? t('desktop.update.downloadProgress', { received: formatFileSize(state.downloadedBytes ?? 0), total: formatFileSize(state.totalBytes) }) : t('desktop.update.downloading')
  if (state.mode === 'open-package') {
    if (state.reason === 'portable-package')
      return t('desktop.update.portableInstallation')
    return t(state.status === 'ready' ? 'desktop.update.openReady' : 'desktop.update.manualInstallation')
  }
  if (installationDescription.value)
    return ''
  if (state.mode === 'manual') {
    if (state.status !== 'ready')
      return t('desktop.update.systemPackage')
    return t(state.reason === 'installer-unavailable' ? 'desktop.update.installStepsFailed' : 'desktop.update.manualReady')
  }
  if (state.status === 'ready')
    return t(state.reason === 'system-package' ? 'desktop.update.linuxReadyDescription' : 'desktop.update.readyDescription')
  return state.totalBytes ? t('desktop.update.packageSize', { size: formatFileSize(state.totalBytes) }) : ''
})
</script>

<template>
  <div v-if="description || installationDescription" class="desktop-update-delivery-status grid gap-[0.5rem] min-w-0">
    <p v-if="installationDescription" class="m-0 text-warning text-[13px] leading-[1.6]" data-testid="update-installation-failure" role="status">
      {{ installationDescription }}
    </p>
    <NProgress v-if="downloading" type="line" :percentage="current?.progressPercent ?? 0" :height="4" />
    <NAlert v-if="current?.status === 'error'" type="warning" :title="t(current.failure === 'verification' ? 'desktop.update.verificationFailed' : 'desktop.update.downloadFailed')" role="alert">
      {{ description }}
    </NAlert>
    <p v-else-if="description" class="m-0 text-muted text-[12px] leading-[1.6] [overflow-wrap:anywhere]" role="status">
      {{ description }}
    </p>
  </div>
</template>
