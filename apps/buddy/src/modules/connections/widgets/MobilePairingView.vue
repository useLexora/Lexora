<script setup lang="ts">
import type { IncomingConnections } from '../state/useIncomingConnections'
import { ArrowClockwise20Regular, ArrowDownload20Regular, ArrowLeft20Regular, ChevronRight20Regular, Clock20Regular, Timer20Regular, WifiOff20Regular } from '@vicons/fluent'
import { NButton, NQrCode, NSpin, NTooltip } from 'naive-ui'
import { computed } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { DesktopPrivateNetworkSettings } from '@/modules/settings/ui'
import { useDesktopUi } from '@/shared/ui/desktopUiContext'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import mobile from '../assets/mobile.webp'
import { useConnections } from '../connectionsContext'
import { useMobilePairing } from '../state/useMobilePairing'
import ConnectionComputer from './ConnectionComputer.vue'

const props = defineProps<{ state: IncomingConnections }>()
const emit = defineEmits<{ finish: [deviceId?: string] }>()
const { language } = useDesktopUi()
const { t } = useBuddyI18n(language)
const { hostName } = useConnections()
const { status, busy, unavailable, openingRelease, openMobileRelease } = props.state
const { ticket, qr, pin, fingerprint, expired, remaining, issue, canIssue, paired } = useMobilePairing(props.state)
const hint = computed(() => {
  const code = ticket.value
  if (code?.version === 3)
    return t(code.endpoint ? 'connections.directOrRelay' : 'connections.relayOnly')
  if (code?.version === 2)
    return t('connections.directOnly')
  return t(code?.endpoint === status.value?.endpoints.tailscale ? 'connections.tailscaleOnly' : 'connections.lanOnly')
})
const notice = computed(() => {
  if (unavailable.value || !status.value)
    return t('desktop.settings.devices.unavailable')
  if (expired.value)
    return t('desktop.settings.devices.expired')
  if (canIssue.value)
    return t('connections.ended')
  if (status.value.errorCode)
    return t(`desktop.settings.devices.error.${status.value.errorCode}`)
  return t(status.value.enabled ? 'connections.needRoute' : 'connections.paused')
})
</script>

<template>
  <header class="flex flex-none items-center flex-wrap gap-3 min-h-16 px-5 py-2 border-b border-b-solid border-b-border bg-surface">
    <NButton quaternary @click="emit('finish')">
      <template #icon>
        <DesktopIcon :component="ArrowLeft20Regular" />
      </template>
      {{ t('desktop.navigation.connections') }}
    </NButton>
    <DesktopIcon :component="ChevronRight20Regular" :size="15" class="text-muted" />
    <h1 class="text-base font-600 m-0">
      {{ t('connections.pair') }}
    </h1>
    <div class="ml-auto flex gap-4 items-center">
      <NButton text :loading="openingRelease" @click="openMobileRelease">
        <template #icon>
          <DesktopIcon :component="ArrowDownload20Regular" :size="16" />
        </template>
        {{ t('desktop.settings.devices.download') }}
      </NButton>
      <NButton size="small" data-testid="device-pairing-finish" @click="emit('finish', paired?.deviceId)">
        {{ t(paired ? 'connections.view' : 'connections.endPair') }}
      </NButton>
    </div>
  </header>
  <div class="flex flex-1 min-h-0 overflow-auto p-[clamp(12px,3cqw,32px)]">
    <div class="pair-card m-auto grid w-full max-w-190 bg-raised border border-solid border-border overflow-hidden">
      <section class="station flex flex-col justify-center gap-7 min-w-0 p-6 bg-subtle">
        <div class="profile flex flex-col items-center gap-3">
          <ConnectionComputer class="w-34 h-25" />
          <h2 class="text-center break-all text-lg font-600 m-0">
            {{ hostName }}
          </h2>
        </div>
        <DesktopPrivateNetworkSettings :status="status" :disabled="state.disabled.value" :act="state.resetIdentity" @channel="state.setChannel" />
        <p v-if="qr && !busy" class="m-0 text-xs text-muted leading-relaxed">
          {{ hint }}
        </p>
      </section>
      <section class="ticket flex flex-col items-center text-center justify-center gap-3 min-w-0 px-5 py-6" data-testid="device-pairing-code">
        <template v-if="paired">
          <img :src="mobile" alt="" class="h-24">
          <h2 role="status" class="m-0 text-lg break-all">
            {{ paired.name }} · {{ t(`desktop.settings.devices.state.${paired.state}`) }}
          </h2>
          <NButton type="primary" @click="emit('finish', paired.deviceId)">
            {{ t('connections.view') }}
          </NButton>
        </template>
        <NSpin v-else-if="busy" />
        <template v-else-if="qr">
          <h2 class="text-[17px] font-600 m-0">
            {{ t('connections.scan') }}
          </h2>
          <NQrCode data-testid="device-pairing-qr" class="box-content max-w-full border border-solid border-border" :value="qr" :size="236" :padding="16" error-correction-level="M" />
          <div class="flex flex-wrap items-center justify-center gap-x-3 text-[13px]">
            <span>{{ t('connections.enterPin') }}</span>
            <strong class="font-mono text-[22px] font-600 tabular-nums tracking-[0.1em]" data-testid="device-pairing-pin">{{ pin }}</strong>
          </div>
          <div class="grid gap-1 max-w-76">
            <div class="text-[13px]">
              {{ t('connections.serviceFingerprint') }}
              <span class="font-mono select-text" data-testid="device-pairing-fingerprint">{{ fingerprint }}</span>
            </div>
            <p class="m-0 text-muted text-xs leading-relaxed">
              {{ t('connections.verifyPin') }}
            </p>
          </div>
          <div class="flex items-center gap-2 text-[13px] text-muted tabular-nums">
            <DesktopIcon :component="Clock20Regular" :size="16" />
            {{ t('connections.expires', { time: remaining }) }}
            <span class="mx-1 h-4 w-px bg-border" />
            <NTooltip>
              <template #trigger>
                <NButton quaternary size="small" class="buddy-icon-button" data-testid="device-pairing-regenerate" :disabled="!canIssue" :aria-label="t('connections.regenerate')" @click="issue">
                  <DesktopIcon :component="ArrowClockwise20Regular" />
                </NButton>
              </template>
              {{ t('connections.regenerate') }}
            </NTooltip>
          </div>
        </template>
        <template v-else>
          <DesktopIcon :component="expired ? Timer20Regular : WifiOff20Regular" :size="34" class="text-muted" />
          <p role="status" class="m-0 text-sm text-muted max-w-68">
            {{ notice }}
          </p>
          <NButton v-if="canIssue" type="primary" data-testid="device-pairing-regenerate" @click="issue">
            {{ t('connections.regenerate') }}
          </NButton>
          <NButton v-else @click="state.refresh()">
            {{ t('desktop.wsl.refresh') }}
          </NButton>
        </template>
      </section>
    </div>
  </div>
</template>

<style scoped lang="scss">
.pair-card {
  grid-template-columns: 43% minmax(0, 1fr);
  min-height: 460px;
  border-radius: calc(var(--buddy-composer-control-radius) * 2);
  box-shadow: 0 10px 38px color-mix(in srgb, var(--buddy-text-strong) 6%, transparent);
}

.station {
  border-right: 1px solid var(--buddy-border-subtle);
}

@container (max-width: 706px) {
  .pair-card {
    grid-template-columns: minmax(0, 1fr);
    max-width: 430px;
  }

  .station {
    gap: 12px;
    padding: 16px;
    border: none;
    border-bottom: 1px solid var(--buddy-border-subtle);
  }

  .profile {
    flex-direction: row;

    svg {
      width: 64px;
      height: 48px;
    }
  }
}
</style>
