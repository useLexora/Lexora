<script setup lang="ts">
import type { CachedRuntimeArchive } from '@buddy-shared/releases/workspaceRuntime'
import type { WorkspaceConnections } from '../../state/useWorkspaceConnections'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { ChevronRight16Regular } from '@vicons/fluent'
import { NButton, NSpin, useMessage } from 'naive-ui'
import { computed, onScopeDispose, shallowRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { ContentWindowModal } from '@/platform/desktop/contentWindowOverlays'
import { formatFileSize } from '@/shared/lib/formatFileSize'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import ConnectionRuntimeArchive from './ConnectionRuntimeArchive.vue'

const props = defineProps<{ state: WorkspaceConnections, language: BuddyLocale }>()
const { t } = useBuddyI18n(() => props.language)
const { cache, packages, inspecting, busy, operation, wslSupported, refreshRuntime, manage } = props.state
const message = useMessage()
const showCache = shallowRef(false)
const confirm = shallowRef<CachedRuntimeArchive>()
const archives = computed(() => {
  const snapshot = cache.value
  if (!snapshot)
    return []
  const current = snapshot.entries.flatMap(({ target, bytes, archiveDigest }) => archiveDigest ? [{ version: snapshot.version, target, bytes, archiveDigest }] : [])
  return [...current, ...snapshot.previous ?? []]
})
const bytes = computed(() => archives.value.reduce((sum, item) => sum + item.bytes, 0))
const unavailable = computed(() => cache.value?.entries.some(entry => entry.status === 'unavailable'))
let disposed = false
onScopeDispose(() => disposed = true)

function label(item: CachedRuntimeArchive) {
  return item.target === 'linux-x64' ? 'Linux x64' : 'Linux ARM64'
}

async function clear() {
  const item = confirm.value
  confirm.value = undefined
  if (!item)
    return
  const { target, archiveDigest, version } = item
  const result = await manage({ type: 'clear', target, archiveDigest, version })
  if (disposed || result.status === 'canceled')
    return
  if (result.status === 'failed')
    message.error(t(`connectionRuntime.error.${result.reason}`))
  else
    message.success(t('connectionRuntime.done.clear', { target: label(item) }))
}
</script>

<template>
  <section class="grid min-w-0 gap-4 text-[13px] leading-relaxed text-fg">
    <p class="m-0 text-muted">
      {{ t(wslSupported ? 'connectionRuntime.descriptionWsl' : 'connectionRuntime.description') }}
    </p>
    <div v-if="inspecting && !operation" class="flex items-center gap-2 text-muted" role="status">
      <NSpin :size="14" /> {{ t('connectionRuntime.loading') }}
    </div>
    <div v-else-if="!cache || unavailable" class="grid justify-items-start gap-2" role="alert">
      <span class="text-danger">{{ t('connectionRuntime.failed') }}</span>
      <NButton size="small" :disabled="busy" @click="refreshRuntime">
        {{ t('desktop.wsl.retry') }}
      </NButton>
    </div>
    <template v-if="cache">
      <ConnectionRuntimeArchive v-for="item in packages" :key="item.entry.target" v-bind="item" :state="state" :language="language" @clear="confirm = $event" />
      <button v-if="!unavailable && archives.length" type="button" class="ui-focus-ring flex items-center gap-1 border-0 border-y border-y-solid border-y-border bg-transparent px-0 py-3 cursor-pointer text-fg hover:text-accent-text" @click="showCache = true">
        {{ t('connectionRuntime.cache') }}
        <span class="ml-auto text-muted tabular-nums">{{ formatFileSize(bytes) }}</span>
        <DesktopIcon :component="ChevronRight16Regular" :size="16" />
      </button>
      <p class="m-0 text-xs text-muted">
        {{ t('connectionRuntime.note') }}
        <span v-if="cache.entries.some(entry => !entry.verification)">{{ t('connectionRuntime.importHint') }}</span>
      </p>
      <ContentWindowModal v-if="showCache" show preset="card" class="w-[min(28rem,calc(100vw-2rem))]" :title="t('connectionRuntime.cache')" @update:show="showCache = $event">
        <div v-for="item in archives" :key="item.archiveDigest" class="flex items-center flex-wrap gap-2 py-2">
          <span>{{ label(item) }} · v{{ item.version }}</span>
          <span class="ml-auto text-muted text-xs">{{ formatFileSize(item.bytes) }}</span>
          <NButton size="small" quaternary type="error" :disabled="busy || inspecting" @click="confirm = item">
            {{ t('connectionRuntime.clear') }}
          </NButton>
        </div>
        <span v-if="!archives.length" class="text-muted">{{ t('connectionRuntime.empty') }}</span>
      </ContentWindowModal>
      <ContentWindowModal
        v-if="confirm" show preset="dialog" type="warning" :title="t('connectionRuntime.confirmClear', { target: label(confirm) })"
        :content="t('connectionRuntime.clearDescription', { version: confirm.version, size: formatFileSize(confirm.bytes) })"
        :negative-text="t('common.cancel')" :positive-text="t('connectionRuntime.clear')" :positive-button-props="{ type: 'error', disabled: busy || inspecting }"
        @update:show="!$event && (confirm = undefined)" @negative-click="confirm = undefined" @positive-click="clear"
      />
    </template>
  </section>
</template>
