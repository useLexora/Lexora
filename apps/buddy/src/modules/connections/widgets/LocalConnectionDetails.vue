<script setup lang="ts">
import type { IncomingConnections } from '../state/useIncomingConnections'
import { ArrowDownload20Regular, PhoneDesktopAdd20Regular } from '@vicons/fluent'
import { NButton } from 'naive-ui'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { DesktopPrivateNetworkSettings } from '@/modules/settings/ui'
import { useDesktopUi } from '@/shared/ui/desktopUiContext'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import { useConnections } from '../connectionsContext'
import ConnectionComputer from './ConnectionComputer.vue'

const props = defineProps<{ state: IncomingConnections, platform: string }>()
const emit = defineEmits<{ pair: [] }>()
const { language } = useDesktopUi()
const { t } = useBuddyI18n(language)
const { hostName } = useConnections()
const { disabled, openingRelease, openMobileRelease } = props.state
</script>

<template>
  <div class="grid gap-5">
    <div class="flex flex-col gap-2 items-center text-center">
      <ConnectionComputer class="w-29 h-22" />
      <h3 class="m-0 break-all text-lg font-600">
        {{ hostName }}
      </h3>
      <span class="text-muted text-[13px]">{{ platform }}</span>
    </div>
    <DesktopPrivateNetworkSettings :status="state.status.value" :disabled="disabled" :act="state.resetIdentity" @channel="state.setChannel" />
    <NButton block type="primary" :disabled="disabled" @click="emit('pair')">
      <template #icon>
        <DesktopIcon :component="PhoneDesktopAdd20Regular" />
      </template>
      {{ t('connections.pair') }}
    </NButton>
    <NButton text type="primary" :loading="openingRelease" @click="openMobileRelease">
      <template #icon>
        <DesktopIcon :component="ArrowDownload20Regular" />
      </template>
      {{ t('desktop.settings.devices.download') }}
    </NButton>
  </div>
</template>
