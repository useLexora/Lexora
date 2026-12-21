<script setup lang="ts">
import type { PrivateNetworkStatus } from '@buddy-shared/privateNetwork/management'
import { NButton, NPopconfirm, NSwitch } from 'naive-ui'
import { computed } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { requireDesktopApi } from '@/platform/desktop/desktopApi'
import { useDesktopUi } from '@/shared/ui/desktopUiContext'
import DesktopSettingRow from '../shared/DesktopSettingRow.vue'

const props = defineProps<{
  status: PrivateNetworkStatus
  disabled: boolean
  act: (operation: () => Promise<unknown>) => Promise<boolean | undefined>
}>()
const emit = defineEmits<{ toggle: [value: boolean] }>()
const { language } = useDesktopUi()
const { t } = useBuddyI18n(language)
const api = requireDesktopApi().localChat.privateNetwork
const pending = computed(() => props.status.relayAuthorization === 'pending')
const expired = computed(() => props.status.relay?.state === 'expired' || props.status.relayAuthorization === 'required')
const error = computed(() => {
  const issue = props.status.relayAuthorization
  return issue === 'timeout' || issue === 'failed' ? t(`desktop.settings.relay.${issue}`) : null
})
const description = computed(() => {
  const { relay, channels, enabled, relayAuthorization } = props.status
  if (pending.value)
    return t('desktop.settings.relay.pending')
  if (relayAuthorization === 'denied')
    return t('desktop.settings.relay.denied')
  if (!enabled && (!relay || expired.value))
    return t('desktop.settings.relay.allowFirst')
  if (expired.value)
    return t('desktop.settings.relay.expired')
  if (!relay)
    return t('desktop.settings.relay.signedOut')
  if (!channels.relay)
    return t('connections.disabled')
  if (!enabled)
    return t('connections.paused')
  const state = relay.state === 'online' && relay.tunnels ? 'active' : relay.state
  return t(`desktop.settings.relay.${state}`)
})
</script>

<template>
  <DesktopSettingRow :label="t('desktop.settings.relay.title')" :description="description" :error="error" toggle>
    <template v-if="status.relay && !pending" #hint>
      <div class="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
        <span>{{ status.relay.login }}</span>
        <NPopconfirm :positive-text="t('desktop.settings.relay.signOut')" :negative-text="t('common.cancel')" @positive-click="act(() => api.relayLogout({}))">
          <template #trigger>
            <NButton text size="tiny" :disabled="disabled" data-testid="relay-sign-out">
              {{ t('desktop.settings.relay.signOut') }}
            </NButton>
          </template>
          {{ t('desktop.settings.relay.exitConfirm') }}
        </NPopconfirm>
      </div>
    </template>
    <template #default="{ controlAttrs }">
      <NButton v-if="pending" size="small" :disabled="disabled" :aria-describedby="controlAttrs['aria-describedby']" data-testid="relay-cancel-login" @click="act(() => api.cancelRelayLogin({}))">
        {{ t('common.cancel') }}
      </NButton>
      <NButton v-else-if="!status.relay || expired" size="small" :disabled="disabled || !status.enabled" :aria-describedby="controlAttrs['aria-describedby']" data-testid="relay-sign-in" @click="act(() => api.relayLogin({}))">
        {{ t(expired ? 'desktop.settings.relay.signInAgain' : 'desktop.settings.relay.signIn') }}
      </NButton>
      <NSwitch v-else v-bind="controlAttrs" data-testid="connection-channel-relay" :round="false" :value="status.channels.relay" :disabled="disabled" :aria-disabled="disabled" @update:value="emit('toggle', $event)" />
    </template>
  </DesktopSettingRow>
</template>
