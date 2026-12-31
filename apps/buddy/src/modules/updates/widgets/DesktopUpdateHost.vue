<script setup lang="ts">
import type { BuddyI18nKey, BuddyLocale } from '@/i18n/buddyMessages'
import { useDocumentVisibility, useWindowFocus } from '@vueuse/core'
import { useMessage } from 'naive-ui'
import { computed, shallowRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { requireDesktopApi } from '@/platform/desktop/desktopApi'
import { describeUpdateCheckFailure } from '../model/updateFeedback'
import { useUpdateInstallation } from '../state/useUpdateInstallation'
import { useUpdateReminder } from '../state/useUpdateReminder'
import { useDesktopUpdatesContext } from '../updatesContext'
import DesktopUpdateDialog from './DesktopUpdateDialog.vue'
import DesktopUpdateInstallationResult from './DesktopUpdateInstallationResult.vue'
import DesktopUpdateInstallDialog from './DesktopUpdateInstallDialog.vue'
import DesktopUpdateReminder from './DesktopUpdateReminder.vue'

const props = defineProps<{ language: BuddyLocale }>()
const api = requireDesktopApi()
const updates = useDesktopUpdatesContext()
const { available, checking, checkFailure, details, state } = updates
const windowFocused = useWindowFocus()
const visibility = useDocumentVisibility()
const focused = computed(() => windowFocused.value && visibility.value === 'visible')
const { t } = useBuddyI18n(() => props.language)
const message = useMessage()
const pending = shallowRef(false)
const installationVisible = shallowRef(false)
const { notice, failure, dismiss: dismissInstallation, allowReminder } = useUpdateInstallation(updates, focused, installationVisible)
const noticeMatches = computed(() => !!notice.value && notice.value.version === available.value?.latestVersion)
const { reminder, dismiss } = useUpdateReminder(updates, computed(() => focused.value && allowReminder.value), api.localChat)
const manualInstallation = computed(() => {
  const installation = state.value?.manualInstallation
  return installation && installation.version === details.value?.latestVersion && installation.version === available.value?.latestVersion ? installation : undefined
})
watch([() => details.value?.latestVersion, () => !!manualInstallation.value], () => installationVisible.value = false)
const downloadingVersion = shallowRef<string | null>(null)
const delivery = computed(() => {
  const current = state.value?.delivery
  if (current && current.version === downloadingVersion.value && ['available', 'error'].includes(current.status))
    return { ...current, status: 'downloading' as const, progressPercent: 0, downloadedBytes: 0, failure: undefined }
  return current
})

async function runCheck(check: () => Promise<void>) {
  try {
    await check()
  }
  catch {
    message.error(describeUpdateCheckFailure(checkFailure.value, props.language))
  }
}

async function download() {
  const version = details.value?.latestVersion
  if (!version || available.value?.latestVersion !== version || state.value?.delivery?.version !== version || pending.value || downloadingVersion.value === version)
    return
  downloadingVersion.value = version
  try {
    await api.app.updates.download(version)
  }
  catch {
    if (available.value?.latestVersion === version && details.value?.latestVersion === version)
      message.error(t(state.value?.delivery?.failure === 'verification' ? 'desktop.update.verificationFailed' : 'desktop.update.downloadFailed'))
  }
  finally {
    if (downloadingVersion.value === version)
      downloadingVersion.value = null
  }
}

async function action(operation: () => Promise<unknown>, failure: BuddyI18nKey = 'desktop.command.failed') {
  if (pending.value)
    return
  const channel = state.value?.channel
  const version = details.value?.latestVersion
  pending.value = true
  try {
    await operation()
  }
  catch {
    if (channel === state.value?.channel && (!version || details.value?.latestVersion === version))
      message.error(t(failure))
  }
  finally {
    pending.value = false
  }
}

function versionedAction(operation: (version: string) => Promise<unknown>, failure?: BuddyI18nKey) {
  const version = details.value?.latestVersion
  if (!version || available.value?.latestVersion !== version || state.value?.delivery?.version !== version)
    return
  return action(async () => {
    try {
      await operation(version)
    }
    catch (error) {
      // A failed integrity check already has its own warning and download actions.
      const current = state.value?.delivery
      if (current?.version !== version || current.status !== 'error')
        throw error
    }
  }, failure)
}

function openDownloadDirectory() {
  return action(api.app.updates.openDownloadDirectory, 'desktop.update.openDirectoryFailed')
}
</script>

<template>
  <DesktopUpdateInstallationResult
    v-if="notice && focused && !details"
    :installation="notice"
    :delivery="delivery"
    :matching="noticeMatches"
    :language="language"
    :pending="pending || (checking && !noticeMatches)"
    @dismiss="dismissInstallation"
    @open="noticeMatches ? action(updates.openDetails) : runCheck(updates.checkOrOpen)"
  />
  <DesktopUpdateReminder
    v-else-if="reminder && focused"
    :result="reminder"
    :language="language"
    :pending="pending"
    @dismiss="dismiss"
    @open="action(updates.openDetails)"
    @ignore="version => action(() => updates.ignore(version))"
    @snooze="(version, delay) => action(() => updates.snooze(version, delay))"
  />
  <DesktopUpdateDialog
    :show="details !== null && !installationVisible"
    :result="details"
    :delivery="delivery"
    :channel="state?.channel"
    :ignored="state?.ignoredVersion === details?.latestVersion"
    :checking="checking"
    :check-failure="checkFailure"
    :installation-failure="failure"
    :reminder-deferred-until="state?.result?.latestVersion === details?.latestVersion ? state?.reminderDeferredUntil : null"
    :latest-version="state?.result?.latestVersion"
    :language="language"
    :pending="pending"
    :manual-installation="!!manualInstallation"
    :write-clipboard-text="api.clipboard.writeText"
    @update:show="!$event && updates.closeDetails()"
    @open-release="url => action(() => api.app.openReleasePage(url), 'desktop.update.openReleaseFailed')"
    @ignore="version => action(() => updates.ignore(version))"
    @restore="version => action(() => updates.restore(version))"
    @cancel-snooze="version => action(() => updates.cancelSnooze(version))"
    @snooze="(version, delay) => action(() => updates.snooze(version, delay))"
    @show-latest="action(updates.openDetails)"
    @check="runCheck(updates.check)"
    @download="download"
    @cancel-download="versionedAction(api.app.updates.cancelDownload)"
    @install="versionedAction(api.app.updates.install, 'desktop.update.startInstallFailed')"
    @show-installation="installationVisible = true"
    @open-package="versionedAction(api.app.updates.openPackage, 'desktop.update.openPackageFailed')"
    @open-download-directory="openDownloadDirectory"
  />
  <DesktopUpdateInstallDialog
    v-if="manualInstallation"
    :show="installationVisible && details !== null"
    :installation="manualInstallation"
    :language="language"
    :failed="delivery?.reason === 'installer-unavailable'"
    :pending="pending"
    :write-clipboard-text="api.clipboard.writeText"
    @update:show="installationVisible = $event"
    @open-directory="openDownloadDirectory"
    @quit="action(() => api.commands.execute('app.quit'))"
  />
</template>
