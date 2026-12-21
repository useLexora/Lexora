<script setup lang="ts">
import type { WslDistribution } from '@buddy-shared/releases/workspaceRuntime'
import type { WorkspaceConnections } from '../../state/useWorkspaceConnections'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { NButton, useMessage } from 'naive-ui'
import { computed, onScopeDispose } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { ContentWindowModal } from '@/platform/desktop/contentWindowOverlays'
import wslImage from '../../assets/wsl.webp'

const props = defineProps<{ state: WorkspaceConnections, language: BuddyLocale, distribution: WslDistribution }>()
const emit = defineEmits<{ close: [], added: [id: string] }>()
const { t } = useBuddyI18n(() => props.language)
const { preparing, busy, listing, operation, prepare } = props.state
const message = useMessage()
const current = computed(() => preparing.value?.id === props.distribution.id ? preparing.value : null)
const canSelect = computed(() => !listing.value && !operation.value && (!preparing.value || current.value?.local === false))
let disposed = false
onScopeDispose(() => {
  disposed = true
})

async function start(local: boolean) {
  const distribution = props.distribution
  const result = await prepare(distribution, local)
  if (disposed || result.status === 'canceled')
    return
  if (result.status === 'failed') {
    message.error(t(`desktop.wsl.error.${result.reason}`))
    return
  }
  message.success(t('connectionRuntime.wsl.done', { name: distribution.name }))
  emit('added', distribution.id)
}
</script>

<template>
  <ContentWindowModal
    show preset="card" class="w-[min(31rem,calc(100vw-2rem))] [overflow-wrap:anywhere]" :title="t('connectionRuntime.wsl.confirm', { name: distribution.name })"
    :mask-closable="!current" :closable="!current" :close-on-esc="!current" @update:show="!$event && !current && emit('close')"
  >
    <div class="grid min-w-0 gap-3 text-[13px] leading-relaxed">
      <div class="flex items-center gap-3">
        <img class="w-12 h-10 object-contain select-none" :src="wslImage" alt="" draggable="false">
        <strong class="min-w-0 font-600 text-fg [overflow-wrap:anywhere]">WSL 2 · {{ distribution.name }}</strong>
      </div>
      <p class="m-0">
        {{ t('connectionRuntime.wsl.confirmDescription') }}
      </p>
      <code class="rounded-control bg-subtle px-3 py-2 text-xs font-mono [overflow-wrap:anywhere]">~/.local/share/lexora/workspace-runtime</code>
      <p class="m-0 text-muted">
        {{ t('connectionRuntime.wsl.source') }}
      </p>
      <span v-if="current" class="text-accent-text" role="status">{{ t('connectionRuntime.wsl.preparing') }}</span>
    </div>
    <template #footer>
      <div class="flex flex-wrap items-center justify-end gap-2">
        <NButton class="mr-auto" text type="primary" :disabled="!canSelect" :loading="!!current?.local" @click="start(true)">
          {{ t('connectionRuntime.wsl.local') }}
        </NButton>
        <NButton :disabled="!!current" @click="emit('close')">
          {{ t('common.cancel') }}
        </NButton>
        <NButton type="primary" :disabled="listing || busy" :loading="current?.local === false" @click="start(false)">
          {{ t('connectionRuntime.wsl.confirmAction') }}
        </NButton>
      </div>
    </template>
  </ContentWindowModal>
</template>
