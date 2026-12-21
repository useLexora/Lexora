<script setup lang="ts">
import type { PrivateNetworkStatus } from '@buddy-shared/privateNetwork/management'
import { NSwitch } from 'naive-ui'
import { computed } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { useDesktopUi } from '@/shared/ui/desktopUiContext'
import DesktopExperimentalTag from '@/shared/ui/tag/DesktopExperimentalTag.vue'
import DesktopCloudAccountRow from '../profile/DesktopCloudAccountRow.vue'

const props = defineProps<{ status: PrivateNetworkStatus, disabled: boolean }>()
const emit = defineEmits<{ toggle: [value: boolean] }>()
const { language } = useDesktopUi()
const { t } = useBuddyI18n(language)
const description = computed(() => {
  const { cloudAccount, relay, channels, enabled } = props.status
  if (!cloudAccount)
    return t('desktop.settings.relay.signedOut')
  if (!channels.relay || !enabled)
    return `${cloudAccount.login} · ${t(!channels.relay ? 'connections.disabled' : 'connections.paused')}`
  const state = relay?.state === 'online' && relay.tunnels ? 'active' : relay?.state ?? 'offline'
  return `${cloudAccount.login} · ${t(`desktop.settings.relay.${state}`)}`
})
</script>

<template>
  <DesktopCloudAccountRow :label="t('desktop.settings.relay.title')" :description="description" :disabled="disabled">
    <template #labelExtra>
      <DesktopExperimentalTag :language="language" />
    </template>
    <template #signedIn="{ controlAttrs, disabled: blocked }">
      <NSwitch v-bind="controlAttrs" data-testid="connection-channel-relay" :round="false" :value="status.channels.relay" :disabled="blocked" :aria-disabled="blocked" @update:value="emit('toggle', $event)" />
    </template>
  </DesktopCloudAccountRow>
</template>
