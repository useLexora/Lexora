<script setup lang="ts">
import type { PrivateNetworkChannels, PrivateNetworkStatus } from '@buddy-shared/privateNetwork/management'
import { Cloud20Regular, Copy20Regular, GlobeShield20Regular, Wifi120Regular } from '@vicons/fluent'
import { NButton, NPopconfirm, NSwitch, useMessage } from 'naive-ui'
import { computed } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { requireDesktopApi } from '@/platform/desktop/desktopApi'
import { useDesktopUi } from '@/shared/ui/desktopUiContext'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import DesktopSettingRow from '../shared/DesktopSettingRow.vue'
import DesktopRelaySettings from './DesktopRelaySettings.vue'

const props = defineProps<{
  status: PrivateNetworkStatus | null
  disabled: boolean
  act: (operation: () => Promise<unknown>) => Promise<boolean | undefined>
}>()
const emit = defineEmits<{ channel: [channel: keyof PrivateNetworkChannels, value: boolean] }>()
const { language } = useDesktopUi()
const { t } = useBuddyI18n(language)
const api = requireDesktopApi().localChat.privateNetwork
const message = useMessage()
const routes = computed(() => {
  const status = props.status
  if (!status)
    return []
  return (['lan', 'tailscale'] as const).map((channel) => {
    const enabled = status.channels[channel]
    const endpoint = status.endpoints[channel]
    const address = status.enabled && enabled && endpoint ? new URL(endpoint).host : ''
    return {
      channel,
      enabled,
      address,
      label: channel === 'lan' ? t('connections.lan') : 'Tailscale',
      icon: channel === 'lan' ? Wifi120Regular : GlobeShield20Regular,
      description: address || t(!enabled ? 'connections.disabled' : status.enabled ? 'connections.noAddress' : 'connections.paused'),
    }
  })
})

async function copy(address: string) {
  try {
    await requireDesktopApi().clipboard.writeText(address)
    message.success(t('desktop.chat.copied'))
  }
  catch { message.error(t('desktop.chat.copyFailed')) }
}
</script>

<template>
  <div v-if="status" class="channels text-[13px] border-t border-t-solid border-t-border">
    <div v-for="route in routes" :key="route.channel" class="flex gap-3 items-center border-b border-b-solid border-b-border">
      <DesktopIcon :component="route.icon" :size="20" :class="route.address ? 'text-accent-text' : 'text-muted'" />
      <DesktopSettingRow :label="route.label" :description="route.description" toggle>
        <template v-if="route.address" #labelExtra>
          <NButton class="buddy-icon-button" quaternary size="tiny" :aria-label="t('connections.copy', { name: route.label })" @click="copy(route.address)">
            <DesktopIcon :component="Copy20Regular" :size="15" />
          </NButton>
        </template>
        <template #default="{ controlAttrs }">
          <NSwitch v-bind="controlAttrs" :data-testid="`connection-channel-${route.channel}`" :round="false" :value="route.enabled" :disabled="disabled" :aria-disabled="disabled" @update:value="emit('channel', route.channel, $event)" />
        </template>
      </DesktopSettingRow>
    </div>
    <div class="flex gap-3 items-center border-b border-b-solid border-b-border">
      <DesktopIcon :component="Cloud20Regular" :size="20" :class="status.relay?.state === 'online' ? 'text-accent-text' : 'text-muted'" />
      <DesktopRelaySettings :status="status" :disabled="disabled" :act="act" @toggle="emit('channel', 'relay', $event)" />
    </div>
    <NPopconfirm v-if="status.errorCode === 'TLS_IDENTITY_UNAVAILABLE'" @positive-click="act(() => api.resetIdentity({}))">
      <template #trigger>
        <NButton block type="error" secondary class="mt-4" :disabled="disabled">
          {{ t('desktop.settings.devices.reset') }}
        </NButton>
      </template>
      {{ t('desktop.settings.devices.resetConfirm') }}
    </NPopconfirm>
  </div>
</template>

<style scoped lang="scss">
.channels :deep(.desktop-settings-row) {
  --setting-row-px: 0;
  --setting-description-size: 12px;
  display: flex;
  flex-wrap: wrap;
  min-width: 0;
  flex: 1;
  overflow-wrap: anywhere;
  gap: 8px;

  > :first-child {
    flex: 1 1 130px;
  }
}
</style>
