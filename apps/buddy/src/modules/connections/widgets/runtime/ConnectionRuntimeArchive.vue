<script setup lang="ts">
import type { CachedRuntimeArchive, WorkspaceRuntimeCacheEntry } from '@buddy-shared/releases/workspaceRuntime'
import type { WorkspaceConnections } from '../../state/useWorkspaceConnections'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { MoreHorizontal20Regular } from '@vicons/fluent'
import { NButton, NDropdown, NProgress, useMessage } from 'naive-ui'
import { computed, onScopeDispose, shallowRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { ContentWindowModal } from '@/platform/desktop/contentWindowOverlays'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'

const props = defineProps<{
  entry: WorkspaceRuntimeCacheEntry
  previous?: CachedRuntimeArchive
  status: WorkspaceRuntimeCacheEntry['status'] | 'update'
  state: WorkspaceConnections
  language: BuddyLocale
}>()
const emit = defineEmits<{ clear: [archive: CachedRuntimeArchive] }>()
const { t } = useBuddyI18n(() => props.language)
const { cache, inspecting, operation, progress, busy, manage } = props.state
const message = useMessage()
const target = computed(() => props.entry.target === 'linux-x64' ? 'Linux x64' : 'Linux ARM64')
const active = computed(() => operation.value?.target === props.entry.target ? operation.value.type : null)
const disabled = computed(() => busy.value || inspecting.value || props.entry.status === 'unavailable')
const optional = computed(() => props.previous?.compatible === true)
const primary = computed(() => props.previous ? 'upgrade' : props.status === 'invalid' ? 'repair' : 'download')
const details = shallowRef(false)
const options = computed(() => [
  { key: 'import', label: t('connectionRuntime.import') },
  { key: 'verify', label: t('connectionRuntime.verify'), show: !!props.entry.archiveDigest },
  { key: 'details', label: t('connectionRuntime.checksum'), show: !!props.entry.verification },
  { key: 'clear', label: t('connectionRuntime.clear'), show: !!props.entry.archiveDigest },
])
let disposed = false
onScopeDispose(() => disposed = true)

async function run(type: 'verify' | 'download' | 'import' | 'clear' | 'details') {
  if (disabled.value || !cache.value)
    return
  if (type === 'details') {
    details.value = true
    return
  }
  const { archiveDigest, bytes, target: arch } = props.entry
  if (type === 'clear') {
    if (archiveDigest)
      emit('clear', { version: cache.value.version, target: arch, archiveDigest, bytes })
    return
  }
  const result = await manage({ type, target: arch })
  if (disposed || result.status === 'canceled')
    return
  if (result.status === 'failed')
    message.error(t(`connectionRuntime.error.${result.reason}`))
  else
    message.success(t(`connectionRuntime.done.${type}`, { target: target.value }))
}
</script>

<template>
  <section :data-runtime-target="entry.target" class="grid gap-2 min-w-0 border-t border-t-solid border-t-border pt-4">
    <div class="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
      <h3 class="m-0 text-[14px] font-600">
        {{ target }}
      </h3>
      <span role="status" :class="active || status === 'update' ? 'text-accent-text' : status === 'verified' ? 'text-success' : status === 'missing' ? 'text-muted' : 'text-warning'">
        {{ active ? t(`connectionRuntime.busy.${active}`) : t(`connectionRuntime.${status}`) }}
      </span>
    </div>
    <NProgress v-if="active && progress !== undefined" type="line" :percentage="progress" :height="4" />
    <div v-if="status !== 'unavailable' && cache" class="flex flex-wrap items-center gap-2">
      <div class="text-muted tabular-nums" :class="status === 'verified' ? 'mr-auto' : 'w-full'">
        <template v-if="status === 'missing'">
          {{ t('connectionRuntime.onDemand') }}
        </template>
        <template v-else-if="optional && previous">
          v{{ previous.version }} · {{ t('connectionRuntime.optional', { version: cache.version }) }}
        </template>
        <template v-else>
          <span v-if="previous">v{{ previous.version }} → </span>v{{ cache.version }}
        </template>
      </div>
      <NButton v-if="optional || status !== 'verified'" :type="optional || status === 'missing' ? 'default' : 'primary'" size="small" :loading="active === 'download'" :disabled="disabled" @click="run('download')">
        {{ t(`connectionRuntime.${primary}`) }}
      </NButton>
      <NDropdown trigger="click" :options="options" :disabled="disabled" @select="run">
        <NButton class="buddy-icon-button" size="small" :disabled="disabled" :aria-label="t('connectionRuntime.more', { target })">
          <DesktopIcon :component="MoreHorizontal20Regular" :size="18" />
        </NButton>
      </NDropdown>
    </div>
    <ContentWindowModal v-if="details && entry.verification" show preset="card" class="w-[min(28rem,calc(100vw-2rem))]" :title="t('connectionRuntime.checksum')" @update:show="details = $event">
      <div>{{ target }} · SHA-256 · {{ t(`connectionRuntime.${entry.verification}`) }}</div>
      <code v-if="entry.archiveDigest" class="block mt-2 break-all select-text">{{ entry.archiveDigest }}</code>
    </ContentWindowModal>
  </section>
</template>
