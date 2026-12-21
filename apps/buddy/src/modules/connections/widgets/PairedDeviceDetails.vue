<script setup lang="ts">
import type { ConnectionNode } from '../model/connectionGraph'
import { PlugDisconnected20Regular } from '@vicons/fluent'
import { NButton, NPopconfirm } from 'naive-ui'
import { computed } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { useDesktopUi } from '@/shared/ui/desktopUiContext'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import mobile from '../assets/mobile.webp'
import tablet from '../assets/tablet.webp'
import { deviceSystem } from '../model/connectionNodes'

const props = defineProps<{ node: Extract<ConnectionNode, { kind: 'mobile' }>, disabled: boolean }>()
const emit = defineEmits<{ revoke: [id: string] }>()
const { language } = useDesktopUi()
const { t } = useBuddyI18n(language)
const fields = computed(() => {
  const { device, routeLabels, relayNode } = props.node
  const date = new Intl.DateTimeFormat(language.value, { dateStyle: 'medium', timeStyle: 'short' })
  const unknown = t('desktop.settings.devices.unknownValue')
  return [
    [t('connections.authorization'), t(`desktop.settings.devices.state.${device.state}`)],
    [t('connections.route'), routeLabels.join(' · ')],
    ...relayNode ? [[t('connections.relayNode'), relayNode] as const] : [],
    [t('desktop.settings.devices.lastSeen'), device.lastSeenAt ? date.format(new Date(device.lastSeenAt)) : t('desktop.settings.devices.neverSeen')],
    [t('desktop.settings.devices.pairedAt'), device.confirmedAt ? date.format(new Date(device.confirmedAt)) : unknown],
    [t('desktop.settings.devices.manufacturer'), device.profile?.manufacturer ?? unknown],
    [t('desktop.settings.devices.model'), device.profile?.model ?? device.name],
    [t('desktop.settings.devices.appVersion'), device.profile?.appVersion ?? unknown],
    [t('desktop.settings.devices.id'), device.deviceId],
  ] as const
})
</script>

<template>
  <div class="grid gap-5">
    <div class="flex flex-col items-center gap-2 text-center">
      <img class="w-30 h-24 object-contain" :src="node.tablet ? tablet : mobile" alt="" draggable="false">
      <h3 class="m-0 text-lg font-600 break-all">
        {{ node.name }}
      </h3>
      <span class="text-muted text-[13px]">{{ deviceSystem(node.device, t) }}</span>
    </div>
    <dl class="m-0 grid gap-3 text-[13px]">
      <div v-for="[label, value] in fields" :key="label" class="grid grid-cols-[auto_minmax(0,1fr)] gap-4">
        <dt class="text-muted">
          {{ label }}
        </dt>
        <dd class="m-0 text-right [overflow-wrap:anywhere]" :class="{ 'font-mono text-xs': value === node.device.deviceId }">
          {{ value }}
        </dd>
      </div>
    </dl>
    <p v-if="!node.device.profile" class="m-0 text-xs text-muted">
      {{ t('desktop.settings.devices.noProfile') }}
    </p>
    <NPopconfirm :positive-text="t('desktop.settings.devices.revoke')" :negative-text="t('common.cancel')" @positive-click="emit('revoke', node.device.deviceId)">
      <template #trigger>
        <NButton block type="error" secondary :disabled="disabled">
          <template #icon>
            <DesktopIcon :component="PlugDisconnected20Regular" />
          </template>
          {{ t('desktop.settings.devices.revoke') }}
        </NButton>
      </template>
      <div class="max-w-68">
        {{ t('desktop.settings.devices.revokeConfirm') }}
      </div>
    </NPopconfirm>
  </div>
</template>
