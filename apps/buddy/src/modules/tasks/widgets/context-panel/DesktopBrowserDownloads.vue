<script setup lang="ts">
import type { DesktopBrowserApi } from '@buddy-electron/shared/desktopApi'
import type { BrowserDownload } from '@buddy-shared/browser/browserDownloads'
import type { BuddyI18nKey, BuddyLocale } from '@/i18n/buddyI18n'
import { ArrowDownload20Regular } from '@vicons/fluent'
import { NButton, useMessage } from 'naive-ui'
import { computed, onScopeDispose, shallowReactive, shallowRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { ContentWindowPopover, ContentWindowTooltip } from '@/platform/desktop/contentWindowOverlays'
import { formatFileSize } from '@/shared/lib/formatFileSize'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'

const props = defineProps<{
  api: Pick<DesktopBrowserApi, 'listDownloads' | 'onDownloadsChanged' | 'downloadAction'>
  sessionId: string
  language: BuddyLocale
}>()
const { t } = useBuddyI18n(() => props.language)
const message = useMessage()
const open = shallowRef(false)
const downloads = shallowRef<BrowserDownload[]>()
const failed = shallowRef(false)
const pending = shallowReactive(new Set<string>())
const statuses = {
  progressing: { label: 'desktop.context.browserDownloading', action: 'cancel' },
  completed: { label: 'desktop.context.browserDownloadCompleted', action: 'reveal' },
  cancelled: { label: 'desktop.context.browserDownloadCancelled', action: null },
  interrupted: { label: 'desktop.context.browserDownloadInterrupted', action: null },
} satisfies Record<BrowserDownload['status'], { label: BuddyI18nKey, action: 'cancel' | 'reveal' | null }>
const activeCount = computed(() => downloads.value?.filter(item => item.status === 'progressing').length ?? 0)
const countLabel = computed(() => activeCount.value ? t('desktop.context.browserDownloadCount', { count: activeCount.value }) : undefined)
const rows = computed(() => downloads.value?.map(item => ({
  ...item,
  ...statuses[item.status],
  percent: item.status === 'progressing' && item.totalBytes > 0 ? Math.min(100, Math.floor(item.receivedBytes * 100 / item.totalBytes)) : null,
})))
let disposed = false
let refreshing = false
let queued = false

async function refresh() {
  queued = true
  if (refreshing)
    return
  refreshing = true
  while (queued) {
    queued = false
    const next = await props.api.listDownloads(props.sessionId).catch(() => null)
    if (disposed)
      return
    failed.value = !next
    if (next)
      downloads.value = next
  }
  refreshing = false
}

const unsubscribe = props.api.onDownloadsChanged(refresh)
onScopeDispose(() => {
  disposed = true
  unsubscribe()
})
void refresh()

async function runAction(id: string, action: 'cancel' | 'reveal') {
  if (pending.has(id))
    return
  pending.add(id)
  const ok = await props.api.downloadAction(props.sessionId, id, action).catch(() => false)
  if (disposed)
    return
  pending.delete(id)
  if (!ok)
    message.error(t(action === 'cancel' ? 'desktop.context.browserDownloadCancelFailed' : 'desktop.context.browserDownloadRevealFailed'))
  if (action === 'cancel')
    void refresh()
}
</script>

<template>
  <ContentWindowPopover v-model:show="open" over-browser trigger="click" placement="bottom-end" :show-arrow="false" :theme-overrides="{ padding: '0' }">
    <template #trigger="triggerProps">
      <ContentWindowTooltip placement="top" :disabled="open">
        <template #trigger>
          <button
            v-bind="triggerProps"
            class="desktop-browser-toolbar__action relative grid w-9 h-9 flex-none place-items-center border-0 rounded-icon cursor-pointer ui-focus-ring"
            :class="open ? 'bg-accent-subtle text-accent-text' : 'bg-transparent text-muted hover:(bg-hover text-strong)'"
            data-testid="browser-downloads" type="button" :aria-expanded="open" :aria-label="t('desktop.context.browserDownloads')" :aria-description="countLabel"
          >
            <DesktopIcon aria-hidden="true" :component="ArrowDownload20Regular" />
            <span v-if="activeCount" class="absolute top-0 right-0 min-w-[14px] rounded-micro bg-accent px-[3px] text-[10px] leading-[14px] tabular-nums text-on-accent" aria-hidden="true">{{ activeCount }}</span>
          </button>
        </template>
        <span role="tooltip">{{ countLabel ?? t('desktop.context.browserDownloads') }}</span>
      </ContentWindowTooltip>
    </template>
    <section class="w-[21rem] text-[13px] text-fg" data-testid="browser-downloads-panel" :aria-label="t('desktop.context.browserDownloads')">
      <h3 class="m-0 px-3 pt-2 pb-1 text-[13px] font-600 text-strong">
        {{ t('desktop.context.browserDownloads') }}
      </h3>
      <div v-if="failed" class="flex items-center justify-between gap-2 px-3 pb-2 text-danger" role="status">
        {{ t('desktop.context.browserDownloadsFailed') }}
        <NButton size="small" quaternary @click="refresh">
          {{ t('desktop.context.retry') }}
        </NButton>
      </div>
      <div v-else-if="!rows?.length" class="px-3 pt-1 pb-3 text-muted" role="status">
        {{ t(rows ? 'desktop.context.browserDownloadsEmpty' : 'desktop.context.browserDownloadsLoading') }}
      </div>
      <ul v-else class="m-0 max-h-[20rem] list-none overflow-y-auto px-1 pb-1">
        <li v-for="row in rows" :key="row.id" class="flex items-center gap-2 px-2 py-2" :data-download-status="row.status">
          <div class="min-w-0 flex-1">
            <ContentWindowTooltip placement="top">
              <template #trigger>
                <bdi class="block truncate">{{ row.filename }}</bdi>
              </template>
              <bdi class="block max-w-[min(26rem,80vw)] break-all">{{ row.filename }}</bdi>
            </ContentWindowTooltip>
            <div class="text-[12px] tabular-nums text-muted">
              <span :class="{ 'text-danger': row.status === 'interrupted' }">{{ t(row.label) }}</span>
              <span v-if="row.percent !== null" class="ml-1">{{ row.percent }}%</span>
              · {{ formatFileSize(row.receivedBytes) }}<template v-if="row.percent !== null">
                / {{ formatFileSize(row.totalBytes) }}
              </template>
            </div>
            <div v-if="row.percent !== null" class="mt-1 h-[3px] overflow-hidden rounded-micro bg-subtle" role="progressbar" :aria-label="row.filename" :aria-valuenow="row.percent">
              <div class="h-full bg-accent" :style="{ width: `${row.percent}%` }" />
            </div>
          </div>
          <NButton
            v-if="row.action" size="small" quaternary :loading="pending.has(row.id)" :data-testid="`browser-download-${row.action}`"
            @click="runAction(row.id, row.action)"
          >
            {{ t(row.action === 'cancel' ? 'desktop.context.browserDownloadCancel' : 'desktop.context.browserDownloadReveal') }}
          </NButton>
        </li>
      </ul>
    </section>
  </ContentWindowPopover>
</template>
