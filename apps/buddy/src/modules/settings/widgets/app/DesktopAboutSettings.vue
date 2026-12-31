<script setup lang="ts">
import type { DesktopAppInfo } from '@buddy-electron/shared/desktopApi'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { NButton, NTag, useMessage } from 'naive-ui'
import { computed } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { describeUpdateCheckFailure, isInstallationUnconfirmed, useDesktopUpdatesContext } from '@/modules/updates'
import { requireDesktopApi } from '@/platform/desktop/desktopApi'
import { BRAND_ASSET_URLS } from '@/shared/branding/brandAssets'

const props = defineProps<{
  appInfo: DesktopAppInfo | null
  language: BuddyLocale
}>()
const { t } = useBuddyI18n(() => props.language)
const api = requireDesktopApi()
const message = useMessage()
const updates = useDesktopUpdatesContext()
const { available, checkFailure, state } = updates
const checking = computed(() => updates.checking.value && !updates.hasLocalUpdate.value)
const installedBeta = computed(() => /-beta\.\d+$/.test(props.appInfo?.version ?? ''))
const availableBeta = computed(() => /-beta\.\d+$/.test(available.value?.latestVersion ?? ''))
const updateLabel = computed(() => {
  const version = available.value?.latestVersion
  const installation = state.value?.installation
  if (installation?.outcome === 'failed' && installation.version === version)
    return t(isInstallationUnconfirmed(installation) ? 'desktop.update.unconfirmedInstall' : 'desktop.update.installationIncomplete')
  if (state.value?.delivery?.reason === 'installer-unavailable' && state.value.delivery.version === version)
    return t('desktop.update.installationIncomplete')
  if (state.value?.ignoredVersion === version)
    return t('desktop.update.skippedTag')
  return t(checkFailure.value ? 'desktop.update.previousVersion' : 'desktop.update.available')
})

async function checkForUpdates() {
  if (checking.value)
    return
  try {
    await updates.checkOrOpen()
  }
  catch {
    message.error(describeUpdateCheckFailure(checkFailure.value, props.language))
  }
}

async function openLink(action: () => Promise<unknown>) {
  try {
    await action()
  }
  catch {
    message.error(t('desktop.command.failed'))
  }
}
</script>

<template>
  <section class="desktop-about-settings grid gap-[1.2rem]">
    <div class="desktop-about-settings__identity flex items-center gap-4">
      <img :src="BRAND_ASSET_URLS.appIcon" alt="" draggable="false">
      <div>
        <h2>Lexora Buddy</h2>
        <div class="desktop-about-settings__version m-0 text-muted text-[0.8rem]">
          <span>{{ t('desktop.about.version', { version: appInfo?.version ?? '—' }) }}</span>
          <NTag v-if="installedBeta" size="small" type="warning" :bordered="false" data-testid="installed-beta-tag">
            {{ t('desktop.update.betaTag') }}
          </NTag>
          <NTag v-if="state?.result?.status === 'up_to_date' && !available && !checking && !checkFailure" size="small" type="success" :bordered="false" role="status">
            {{ t('desktop.update.latestTag') }}
          </NTag>
        </div>
      </div>
    </div>
    <div class="desktop-about-settings__actions">
      <NButton :loading="checking" :disabled="checking" @click="checkForUpdates">
        {{ t('desktop.update.title') }}
      </NButton>
      <NButton secondary @click="openLink(() => api.commands.execute('help.openDocumentation'))">
        {{ t('desktop.command.help.openDocumentation') }}
      </NButton>
      <NButton secondary @click="openLink(() => api.commands.execute('help.openRepository'))">
        {{ t('desktop.command.help.openRepository') }}
      </NButton>
      <NButton secondary @click="openLink(() => api.app.openFeedbackIssue(''))">
        {{ t('desktop.feedback.githubIssue') }}
      </NButton>
    </div>
    <div v-if="available" class="desktop-about-settings__update text-fg text-[0.8rem]" role="status">
      <span>{{ updateLabel }}</span>
      <span>v{{ available.latestVersion }}</span>
      <NTag v-if="availableBeta" size="small" type="warning" :bordered="false">
        {{ t('desktop.update.betaTag') }}
      </NTag>
      <NButton text type="primary" @click="openLink(updates.openDetails)">
        {{ t('desktop.update.view') }}
      </NButton>
    </div>
    <div v-if="appInfo" class="desktop-about-settings__versions text-muted font-mono text-[0.7rem]">
      <span>{{ t('desktop.about.electron', { version: appInfo.electronVersion }) }}</span>
      <span>{{ t('desktop.about.chromium', { version: appInfo.chromiumVersion }) }}</span>
      <span>{{ t('desktop.about.node', { version: appInfo.nodeVersion }) }}</span>
    </div>
  </section>
</template>

<style scoped lang="scss">
.desktop-about-settings__identity img {
  width: 3.5rem;
  height: 3.5rem;
}

.desktop-about-settings__identity h2 {
  margin: 0 0 0.25rem;
  color: var(--buddy-text-strong);
  font-size: 1.15rem;
  font-weight: 650;
}

.desktop-about-settings__actions,
.desktop-about-settings__version,
.desktop-about-settings__update,
.desktop-about-settings__versions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.6rem 1rem;
}
</style>
