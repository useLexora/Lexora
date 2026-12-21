<script setup lang="ts">
import type { BrowserDownload, BrowserDownloadAction } from '@buddy-shared/browser/browserDownloads'
import type { DropdownOption } from 'naive-ui'
import type { BuddyI18nKey, BuddyLocale } from '@/i18n/buddyI18n'
import { isUnfinishedDownload } from '@buddy-shared/browser/browserDownloads'
import { ArrowClockwise20Regular, CommentAdd20Regular, Copy20Regular, Dismiss16Regular, FolderOpen20Regular, Link20Regular, MoreHorizontal20Regular, Pause16Regular, Play16Regular, SubtractCircle20Regular } from '@vicons/fluent'
import { NButton, NEllipsis } from 'naive-ui'
import { computed, h } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { ContentWindowDropdown, ContentWindowTooltip } from '@/platform/desktop/contentWindowOverlays'
import { useContentWindowScope } from '@/platform/desktop/useContentWindowScope'
import { formatFileSize } from '@/shared/lib/formatFileSize'
import { FileIcon } from '@/shared/ui/file-icon'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'

const props = defineProps<{
  item: BrowserDownload
  pending: boolean
  language: BuddyLocale
  canAddToDraft?: boolean
  taskTitle?: string | null
}>()
const emit = defineEmits<{
  action: [action: BrowserDownloadAction]
  addToDraft: []
  openTask: [conversationId: string]
}>()
const { t } = useBuddyI18n(() => props.language)
const { overlayTarget } = useContentWindowScope()
const labels = {
  progressing: 'desktop.context.browserDownloading',
  paused: 'desktop.context.browserDownloadPaused',
  completed: 'desktop.context.browserDownloadCompleted',
  cancelled: 'desktop.context.browserDownloadCancelled',
  interrupted: 'desktop.context.browserDownloadInterrupted',
} satisfies Record<BrowserDownload['status'], BuddyI18nKey>
const buttons = {
  cancel: { label: 'desktop.context.browserDownloadCancel', icon: Dismiss16Regular },
  pause: { label: 'desktop.context.browserDownloadPause', icon: Pause16Regular },
  resume: { label: 'desktop.context.browserDownloadResume', icon: Play16Regular },
  reveal: { label: 'desktop.context.browserDownloadReveal', icon: FolderOpen20Regular },
  retry: { label: 'desktop.context.browserDownloadRetry', icon: ArrowClockwise20Regular },
} as const
const actions = computed<(keyof typeof buttons)[]>(() => {
  switch (props.item.status) {
    case 'progressing': return ['pause', 'cancel']
    case 'paused': return ['resume', 'cancel']
    case 'completed': return ['reveal']
    default: return props.item.hasLink ? ['retry'] : []
  }
})
const showAddToDraft = computed(() => Boolean(props.canAddToDraft && props.item.status === 'completed'))
const options = computed<DropdownOption[]>(() => {
  const result: DropdownOption[] = []
  if (props.item.hasLink)
    result.push({ key: 'copy-link', label: t('desktop.context.browserDownloadCopyLink'), icon: () => h(DesktopIcon, { component: Link20Regular }) })
  if (props.item.status === 'completed')
    result.push({ key: 'copy-path', label: t('desktop.context.browserDownloadCopyPath'), icon: () => h(DesktopIcon, { component: Copy20Regular }) })
  if (!isUnfinishedDownload(props.item))
    result.push({ key: 'remove', label: t('desktop.context.browserDownloadRemove'), icon: () => h(DesktopIcon, { component: SubtractCircle20Regular }) })
  return result
})
const percent = computed(() => isUnfinishedDownload(props.item) && props.item.totalBytes > 0
  ? Math.min(100, Math.floor(props.item.receivedBytes * 100 / props.item.totalBytes))
  : null)
const remaining = computed(() => {
  const { totalBytes, receivedBytes, bytesPerSecond, status } = props.item
  if (status !== 'progressing' || !bytesPerSecond || totalBytes <= receivedBytes)
    return null
  const seconds = Math.ceil((totalBytes - receivedBytes) / bytesPerSecond)
  const [unit, scale] = seconds >= 3600 ? ['hour', 3600] : seconds >= 60 ? ['minute', 60] : ['second', 1]
  const time = new Intl.NumberFormat(props.language, { style: 'unit', unit }).format(Math.ceil(seconds / scale))
  return t('desktop.context.browserDownloadRemaining', { time })
})
const showMeta = computed(() => Boolean(props.item.sourceOrigin || (props.item.conversationId && props.taskTitle)))
</script>

<template>
  <li class="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2.5 rounded-icon py-2 pl-2.5 pr-1.5 hover:bg-hover focus-within:bg-hover" :data-download-status="item.status">
    <FileIcon :name="item.filename" size="medium" />
    <div class="flex min-w-0 flex-col">
      <component
        :is="item.status === 'completed' ? 'button' : 'div'" class="flex min-w-0 border-0 bg-transparent p-0 text-left text-[13px] font-500 leading-5 text-strong ui-focus-ring"
        :class="{ 'cursor-pointer hover:text-accent-text': item.status === 'completed' }"
        v-bind="item.status === 'completed' ? { 'type': 'button', 'disabled': pending, 'aria-label': t('desktop.context.browserDownloadOpen', { filename: item.filename }), 'onClick': () => emit('action', 'open') } : {}"
      >
        <NEllipsis :tooltip="{ to: overlayTarget, delay: 400 }">
          <bdi>{{ item.filename }}</bdi>
          <template #tooltip>
            <bdi class="block max-w-[min(26rem,80vw)] break-all">{{ item.filename }}</bdi>
          </template>
        </NEllipsis>
      </component>
      <div v-if="!isUnfinishedDownload(item)" class="flex flex-wrap items-center gap-x-1.5 text-[12px] tabular-nums leading-[18px] text-muted">
        <span :class="{ 'text-danger': item.status === 'interrupted' }">{{ t(labels[item.status]) }}</span>
        <template v-if="item.receivedBytes || item.status === 'completed'">
          <span aria-hidden="true">·</span>
          <span>{{ formatFileSize(item.receivedBytes) }}</span>
        </template>
        <template v-if="item.sessionClosed">
          <span aria-hidden="true">·</span>
          <span>{{ t('desktop.context.browserDownloadTabClosed') }}</span>
        </template>
      </div>
      <div v-if="showMeta" class="flex min-w-0 items-center gap-1.5 text-[11px] leading-[16px] text-muted">
        <bdi v-if="item.sourceOrigin" class="min-w-0 truncate">{{ item.sourceOrigin }}</bdi>
        <span v-if="item.sourceOrigin && item.conversationId && taskTitle" aria-hidden="true">·</span>
        <button
          v-if="item.conversationId && taskTitle"
          type="button"
          class="min-w-0 truncate border-0 bg-transparent p-0 text-left text-[11px] leading-[16px] text-accent-text cursor-pointer hover:underline ui-focus-ring"
          data-testid="browser-download-task"
          :aria-label="t('desktop.context.browserDownloadOpenTask', { title: taskTitle })"
          @click="emit('openTask', item.conversationId)"
        >
          <bdi>{{ taskTitle }}</bdi>
        </button>
      </div>
    </div>
    <div class="flex items-center">
      <ContentWindowTooltip v-if="showAddToDraft" placement="top">
        <template #trigger>
          <NButton
            class="buddy-icon-button" size="small" quaternary :disabled="pending" data-testid="browser-download-add-to-draft"
            :aria-label="t('desktop.context.browserDownloadAddToDraft')" :aria-description="item.filename" @click="emit('addToDraft')"
          >
            <template #icon>
              <DesktopIcon aria-hidden="true" class="text-muted" :component="CommentAdd20Regular" :size="17" />
            </template>
          </NButton>
        </template>
        {{ t('desktop.context.browserDownloadAddToDraft') }}
      </ContentWindowTooltip>
      <ContentWindowTooltip v-for="action in actions" :key="action" placement="top">
        <template #trigger>
          <NButton
            class="buddy-icon-button" size="small" quaternary :disabled="pending" :data-testid="`browser-download-${action}`"
            :aria-label="t(buttons[action].label)" :aria-description="item.filename" @click="emit('action', action)"
          >
            <template #icon>
              <DesktopIcon aria-hidden="true" class="text-muted" :component="buttons[action].icon" :size="17" />
            </template>
          </NButton>
        </template>
        {{ t(buttons[action].label) }}
      </ContentWindowTooltip>
      <ContentWindowDropdown v-if="options.length" v-slot="triggerProps" trigger="click" placement="bottom-end" size="small" :options="options" :menu-props="() => ({ role: 'menu' })" :node-props="() => ({ role: 'menuitem' })" @select="emit('action', $event)">
        <NButton v-bind="triggerProps" class="buddy-icon-button" size="small" quaternary :disabled="pending" data-testid="browser-download-more" :aria-label="t('desktop.context.browserMoreActions')" :aria-description="item.filename" aria-haspopup="menu">
          <template #icon>
            <DesktopIcon aria-hidden="true" class="text-muted" :component="MoreHorizontal20Regular" :size="17" />
          </template>
        </NButton>
      </ContentWindowDropdown>
    </div>
    <div v-if="isUnfinishedDownload(item)" class="col-start-2 col-span-2 pr-1 text-[12px] tabular-nums leading-[18px] text-muted">
      <div v-if="percent !== null" class="mt-1 mb-1.5 h-1 overflow-hidden rounded-micro bg-border" role="progressbar" :aria-label="item.filename" :aria-valuenow="percent">
        <div class="h-full rounded-micro" :class="item.status === 'paused' ? 'bg-muted' : 'bg-accent'" :style="{ width: `${percent}%` }" />
      </div>
      <div class="flex flex-wrap items-center gap-x-2">
        <span v-if="item.status === 'paused' || percent === null" :class="{ 'text-accent-text': item.status === 'progressing' }">{{ t(labels[item.status]) }}</span>
        <span>{{ formatFileSize(item.receivedBytes) }}<template v-if="percent !== null"> / {{ formatFileSize(item.totalBytes) }}</template></span>
        <span v-if="item.status === 'progressing' && item.bytesPerSecond">{{ formatFileSize(item.bytesPerSecond) }}/s</span>
        <span v-if="remaining">{{ remaining }}</span>
        <span v-if="percent !== null" class="ml-auto font-500" :class="{ 'text-accent-text': item.status === 'progressing' }">{{ percent }}%</span>
      </div>
    </div>
  </li>
</template>
