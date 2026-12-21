<script setup lang="ts">
import type { BrowserDownload, BrowserDownloadAction } from '@buddy-shared/browser/browserDownloads'
import type { DropdownOption } from 'naive-ui'
import type { BrowserDownloadSession } from './browserToolbarMenu'
import type { BuddyI18nKey, BuddyLocale } from '@/i18n/buddyI18n'
import { ArrowDownload20Regular, MoreHorizontal20Regular } from '@vicons/fluent'
import { useMessage } from 'naive-ui'
import { computed, h, nextTick, onScopeDispose, shallowReactive, shallowRef, useTemplateRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { ContentWindowDropdown, ContentWindowPopover, ContentWindowTooltip } from '@/platform/desktop/contentWindowOverlays'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import { useBrowserDraftAttachmentHost } from '@/shared/ui/selection/browserDraftAttachmentContext'
import DesktopBrowserDownloads from './DesktopBrowserDownloads.vue'

const props = defineProps<{
  language: BuddyLocale
  options: DropdownOption[]
  downloads?: BrowserDownloadSession
}>()
const emit = defineEmits<{ select: [key: string | number] }>()
const { t } = useBuddyI18n(() => props.language)
const message = useMessage()
const draftAttachmentHost = useBrowserDraftAttachmentHost()
const moreButton = useTemplateRef<HTMLButtonElement>('moreButton')
const menuOpen = shallowRef(false)
const downloadsOpen = shallowRef(false)
const items = shallowRef<BrowserDownload[]>()
const failed = shallowRef(false)
const pending = shallowReactive(new Set<string>())
const activeCount = computed(() => items.value?.filter(item => item.status === 'progressing').length ?? 0)
const countLabel = computed(() => t('desktop.context.browserDownloadCount', { count: activeCount.value }))
const menuOptions = computed<DropdownOption[]>(() => {
  if (!props.downloads || activeCount.value)
    return props.options
  return [...props.options, {
    key: 'downloads',
    label: t('desktop.context.browserDownloads'),
    icon: () => h(DesktopIcon, { 'aria-hidden': true, 'component': ArrowDownload20Regular }),
    props: { 'role': 'menuitem', 'data-testid': 'browser-downloads-menu' },
  }]
})

async function showMenu(show: boolean) {
  if (show && downloadsOpen.value) {
    downloadsOpen.value = false
    await nextTick()
  }
  menuOpen.value = show
}

function select(key: string | number) {
  if (key === 'downloads')
    downloadsOpen.value = true
  else
    emit('select', key)
}

let disposed = false
let refreshing = false
let queued = false

async function refresh() {
  const session = props.downloads
  if (!session)
    return
  queued = true
  if (refreshing)
    return
  refreshing = true
  while (queued) {
    queued = false
    const next = await session.api.listDownloads(session.sessionId).catch(() => null)
    if (disposed)
      return
    failed.value = !next
    if (next)
      items.value = next
  }
  refreshing = false
}

const unsubscribe = props.downloads?.api.onDownloadsChanged(refresh)
onScopeDispose(() => {
  disposed = true
  unsubscribe?.()
})
void refresh()

const actionErrors: Partial<Record<BrowserDownloadAction, BuddyI18nKey>> = {
  cancel: 'desktop.context.browserDownloadCancelFailed',
  reveal: 'desktop.context.browserDownloadRevealFailed',
  open: 'desktop.context.browserDownloadOpenFailed',
  retry: 'desktop.context.browserDownloadRetryFailed',
}
async function runAction(id: string, action: BrowserDownloadAction) {
  const session = props.downloads
  if (!session || pending.has(id))
    return
  pending.add(id)
  const ok = await session.api.downloadAction(session.sessionId, id, action).catch(() => false)
  if (disposed)
    return
  pending.delete(id)
  if (!ok)
    message.error(t(actionErrors[action] ?? 'desktop.context.browserDownloadFailedAction'))
  else if (action === 'copy-link' || action === 'copy-path')
    message.success(t(action === 'copy-link' ? 'desktop.context.browserDownloadCopiedLink' : 'desktop.context.browserDownloadCopiedPath'))
  if (action === 'cancel' || !ok)
    void refresh()
}

async function addToDraft(item: BrowserDownload) {
  const session = props.downloads
  if (!session || session.profileMode === 'incognito' || !session.api.readDownloadAttachment || !draftAttachmentHost || pending.has(item.id))
    return
  const sessionId = session.sessionId
  pending.add(item.id)
  let attachment: Awaited<ReturnType<NonNullable<typeof session.api.readDownloadAttachment>>> | null = null
  try {
    attachment = await session.api.readDownloadAttachment(item.id)
  }
  catch {
    if (!disposed) {
      pending.delete(item.id)
      message.error(t('desktop.context.browserDownloadAddToDraftFailed'))
    }
    return
  }
  if (disposed)
    return
  pending.delete(item.id)
  downloadsOpen.value = false
  const file = new File([Uint8Array.from(attachment.bytes)], attachment.name, { type: attachment.mimeType })
  const outcome = await draftAttachmentHost.importFileToDraft({
    sourceViewId: session.sourceViewId,
    title: item.filename,
    preferredConversationId: item.conversationId ?? null,
    allowDirectTarget: Boolean(item.conversationId),
    isSourceValid: () => !disposed && props.downloads?.sessionId === sessionId,
    readFile: async () => file,
  })
  if (disposed)
    return
  if (outcome.status === 'added')
    message.success(t(outcome.isNewTask ? 'desktop.context.browserDownloadAddedToNewTask' : 'desktop.context.browserDownloadAddedToDraft', { title: outcome.targetTitle }))
  else if (outcome.status === 'source-changed')
    message.warning(t('desktop.chat.quoteTargetChanged'))
  else if (outcome.status === 'unavailable')
    message.warning(t('desktop.chat.quoteNoTarget'))
  else if (outcome.status === 'import-failed')
    message.error(t('desktop.context.browserDownloadAddToDraftFailed'))
}
</script>

<template>
  <ContentWindowPopover v-model:show="downloadsOpen" over-browser trigger="manual" placement="bottom-end" :show-arrow="false" :theme-overrides="{ padding: '0' }">
    <template #trigger="anchorProps">
      <div v-bind="anchorProps" class="flex flex-none items-center gap-[inherit]">
        <ContentWindowTooltip v-if="activeCount" placement="top" :disabled="downloadsOpen">
          <template #trigger>
            <button
              class="desktop-browser-toolbar__action relative grid w-9 h-9 flex-none place-items-center border-0 rounded-icon cursor-pointer text-accent-text ui-focus-ring"
              :class="downloadsOpen ? 'bg-accent-subtle' : 'bg-transparent hover:bg-hover'"
              data-testid="browser-downloads" type="button" :aria-expanded="downloadsOpen" :aria-label="t('desktop.context.browserDownloads')" :aria-description="countLabel"
              @click="menuOpen = false; downloadsOpen = !downloadsOpen"
            >
              <DesktopIcon aria-hidden="true" :component="ArrowDownload20Regular" :size="18" />
              <span class="absolute top-0 right-0 min-w-[14px] rounded-micro bg-accent px-[3px] text-[10px] leading-[14px] tabular-nums text-on-accent" aria-hidden="true">{{ activeCount }}</span>
            </button>
          </template>
          <span role="tooltip">{{ countLabel }}</span>
        </ContentWindowTooltip>
        <ContentWindowDropdown
          v-slot="triggerProps" :show="menuOpen" over-browser trigger="click" placement="bottom-end" size="small" :options="menuOptions"
          @update:show="showMenu" @escape.prevent.stop="moreButton?.focus({ preventScroll: true })" @select="select"
        >
          <button
            ref="moreButton" v-bind="triggerProps"
            class="desktop-browser-toolbar__action grid w-9 h-9 flex-none place-items-center border-0 rounded-icon cursor-pointer ui-focus-ring"
            :class="menuOpen || (downloadsOpen && !activeCount) ? 'bg-accent-subtle text-accent-text' : 'bg-transparent text-muted hover:(bg-hover text-strong)'"
            data-testid="browser-more" type="button" :aria-label="t('desktop.context.browserMoreActions')" aria-haspopup="menu" :aria-expanded="menuOpen"
          >
            <DesktopIcon aria-hidden="true" :component="MoreHorizontal20Regular" />
          </button>
        </ContentWindowDropdown>
      </div>
    </template>
    <DesktopBrowserDownloads
      v-if="downloads" :session="downloads" :items="items" :failed="failed" :pending="pending" :language="language"
      @retry="refresh" @action="runAction" @add-to-draft="addToDraft" @close="downloadsOpen = false"
    />
  </ContentWindowPopover>
</template>
