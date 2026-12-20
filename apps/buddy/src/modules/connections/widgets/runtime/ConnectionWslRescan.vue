<script setup lang="ts">
import type { WorkspaceConnections } from '../../state/useWorkspaceConnections'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { ArrowSync20Regular } from '@vicons/fluent'
import { NButton, useMessage } from 'naive-ui'
import { onScopeDispose } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'

const props = defineProps<{ state: WorkspaceConnections, language: BuddyLocale }>()
const { t } = useBuddyI18n(() => props.language)
const { listing, busy, refreshWsl } = props.state
const message = useMessage()
let disposed = false
onScopeDispose(() => {
  disposed = true
})

async function rescan() {
  const count = await refreshWsl()
  if (!disposed && count !== undefined)
    message.success(t('connectionRuntime.wsl.detected', { count }))
}
</script>

<template>
  <NButton :loading="listing" :disabled="busy || listing" @click="rescan">
    <template #icon>
      <DesktopIcon :component="ArrowSync20Regular" :size="16" />
    </template>
    {{ t('connectionRuntime.wsl.rescan') }}
  </NButton>
</template>
