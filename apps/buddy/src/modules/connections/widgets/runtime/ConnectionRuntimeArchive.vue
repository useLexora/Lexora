<script setup lang="ts">
import type { WorkspaceRuntimeCacheEntry } from '@buddy-shared/releases/workspaceRuntime'
import type { WorkspaceConnections } from '../../state/useWorkspaceConnections'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { ArrowDownload20Regular, ArrowImport20Regular, ShieldCheckmark20Regular } from '@vicons/fluent'
import { NButton, useMessage } from 'naive-ui'
import { computed, onScopeDispose, shallowRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { ContentWindowModal } from '@/platform/desktop/contentWindowOverlays'
import { formatFileSize } from '@/shared/lib/formatFileSize'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'

const props = defineProps<{ entry: WorkspaceRuntimeCacheEntry, state: WorkspaceConnections, language: BuddyLocale }>()
const { t } = useBuddyI18n(() => props.language)
const { cache, inspecting, operation, busy, manage } = props.state
const message = useMessage()
const target = computed(() => props.entry.target === 'linux-x64' ? 'Linux x64' : 'Linux ARM64')
const active = computed(() => operation.value?.target === props.entry.target ? operation.value.type : null)
const disabled = computed(() => busy.value || inspecting.value || props.entry.status === 'unavailable')
const primary = computed(() => props.entry.status === 'verified' ? 'verify' : 'download')
const confirm = shallowRef<{ digest: string, size: string } | null>(null)
let disposed = false
onScopeDispose(() => {
  disposed = true
})

async function run(type: 'verify' | 'download' | 'import' | 'clear') {
  const digest = confirm.value?.digest
  confirm.value = null
  if (disabled.value || (type === 'clear' && !digest))
    return
  const result = await manage(type === 'clear'
    ? { type, target: props.entry.target, archiveDigest: digest! }
    : { type, target: props.entry.target })
  if (disposed || result.status === 'canceled')
    return
  if (result.status === 'failed')
    message.error(t(`connectionRuntime.error.${result.reason}`))
  else
    message.success(t(`connectionRuntime.done.${type}`, { target: target.value }))
}
</script>

<template>
  <section :data-runtime-target="entry.target" class="grid gap-2.5 min-w-0 border-t border-t-solid border-t-border pt-3">
    <div class="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
      <h3 class="m-0 text-[14px] font-600">
        {{ target }}
      </h3>
      <span role="status" :class="active ? 'text-accent-text' : entry.status === 'verified' ? 'text-success' : entry.status === 'missing' ? 'text-muted' : 'text-danger'">
        {{ active ? t(`connectionRuntime.busy.${active}`) : t(`connectionRuntime.${entry.status}`) }}
      </span>
    </div>
    <div v-if="entry.verification" class="flex flex-wrap items-center gap-x-2 text-xs text-muted">
      <span>SHA-256 · {{ t(`connectionRuntime.${entry.verification}`) }}</span>
      <span v-if="entry.archiveDigest" class="ml-auto tabular-nums">{{ formatFileSize(entry.bytes) }}</span>
    </div>
    <div v-if="entry.status !== 'unavailable'" class="flex flex-wrap items-center gap-2">
      <NButton class="flex-auto" type="primary" size="small" :loading="active === primary" :disabled="disabled" @click="run(primary)">
        <template #icon>
          <DesktopIcon :component="primary === 'verify' ? ShieldCheckmark20Regular : ArrowDownload20Regular" :size="16" />
        </template>
        {{ t(`connectionRuntime.${primary}`) }}
      </NButton>
      <NButton class="flex-auto" size="small" :disabled="disabled" :loading="active === 'import'" @click="run('import')">
        <template #icon>
          <DesktopIcon :component="ArrowImport20Regular" :size="16" />
        </template>
        {{ t('connectionRuntime.import') }}
      </NButton>
    </div>
    <NButton v-if="entry.archiveDigest" class="justify-self-start" text size="small" type="error" :disabled="disabled" @click="confirm = { digest: entry.archiveDigest, size: formatFileSize(entry.bytes) }">
      {{ t('connectionRuntime.clear') }}
    </NButton>
    <ContentWindowModal
      v-if="confirm && cache" show preset="dialog" type="warning" :title="t('connectionRuntime.confirmClear', { target })"
      :content="t('connectionRuntime.clearDescription', { version: cache.version, size: confirm.size })"
      :negative-text="t('common.cancel')" :positive-text="t('connectionRuntime.clear')" :positive-button-props="{ type: 'error', disabled }"
      @update:show="!$event && (confirm = null)" @negative-click="confirm = null" @positive-click="run('clear')"
    />
  </section>
</template>
