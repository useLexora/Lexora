<script setup lang="ts">
import type { BrowserDownload, BrowserDownloadAction } from '@buddy-shared/browser/browserDownloads'
import type { DropdownOption } from 'naive-ui'
import type { BrowserDownloadSession } from './browserToolbarMenu'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { isUnfinishedDownload } from '@buddy-shared/browser/browserDownloads'
import { ArrowDownload20Regular, FolderOpen20Regular, MoreHorizontal20Regular, Settings20Regular, SubtractCircle20Regular } from '@vicons/fluent'
import { NButton, useMessage } from 'naive-ui'
import { computed, h, useTemplateRef } from 'vue'
import { useRouter } from 'vue-router'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { ContentWindowDropdown, ContentWindowTooltip } from '@/platform/desktop/contentWindowOverlays'
import { provideContentWindowScope, useContentWindowScope } from '@/platform/desktop/useContentWindowScope'
import { desktopRouteLocations } from '@/shared/navigation/desktopRoutes'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import DesktopBrowserDownloadRow from './DesktopBrowserDownloadRow.vue'

const props = defineProps<{
  session: BrowserDownloadSession
  items?: BrowserDownload[]
  failed: boolean
  pending: ReadonlySet<string>
  language: BuddyLocale
}>()
const emit = defineEmits<{
  retry: []
  action: [id: string, action: BrowserDownloadAction]
  close: []
}>()
const { t } = useBuddyI18n(() => props.language)
const message = useMessage()
const router = useRouter()
const panel = useTemplateRef<HTMLElement>('panel')
const { ownerDocument } = useContentWindowScope()
provideContentWindowScope({
  ownerDocument: computed(() => panel.value?.ownerDocument ?? ownerDocument.value),
  overlayTarget: computed(() => panel.value ?? undefined),
})
const options = computed<DropdownOption[]>(() => [
  {
    key: 'clear',
    label: t('desktop.context.browserDownloadClear'),
    icon: () => h(DesktopIcon, { component: SubtractCircle20Regular }),
    disabled: props.failed || !props.items?.some(item => !isUnfinishedDownload(item)),
  },
  {
    key: 'settings',
    label: t('desktop.context.browserDownloadSettings'),
    icon: () => h(DesktopIcon, { component: Settings20Regular }),
  },
])
function select(key: string) {
  if (key === 'settings') {
    emit('close')
    void router.push(desktopRouteLocations.settings('browser'))
  }
  else if (key === 'clear') {
    void props.session.api.clearDownloads(props.session.sessionId).catch(() => message.error(t('desktop.context.browserDownloadFailedAction')))
  }
}
function openFolder() {
  void props.session.api.downloadDirectory('open').catch(() => message.error(t('desktop.browser.downloadDirectoryFailed')))
}
</script>

<template>
  <section
    ref="panel" class="w-[clamp(18rem,100vw_-_1rem,24rem)] text-[13px] text-fg"
    data-testid="browser-downloads-panel" :aria-label="t('desktop.context.browserDownloads')"
  >
    <header class="flex items-center gap-1 border-b border-b-solid border-border pl-4 pr-2 py-1.5">
      <h3 class="m-0 flex flex-1 items-center gap-2 text-[14px] font-600 leading-5 text-strong">
        {{ t('desktop.context.browserDownloads') }}
        <span v-if="items?.length && !failed" class="text-[12px] tabular-nums font-400 text-muted">{{ items.length }}</span>
      </h3>
      <ContentWindowTooltip placement="top">
        <template #trigger>
          <NButton class="buddy-icon-button" quaternary size="small" :aria-label="t('desktop.context.browserDownloadFolder')" @click="openFolder">
            <template #icon>
              <DesktopIcon aria-hidden="true" :component="FolderOpen20Regular" :size="17" />
            </template>
          </NButton>
        </template>
        {{ t('desktop.context.browserDownloadFolder') }}
      </ContentWindowTooltip>
      <ContentWindowDropdown v-slot="triggerProps" trigger="click" placement="bottom-end" size="small" :options="options" :menu-props="() => ({ role: 'menu' })" :node-props="() => ({ role: 'menuitem' })" @select="select">
        <NButton v-bind="triggerProps" class="buddy-icon-button" quaternary size="small" aria-haspopup="menu" :aria-label="t('desktop.context.browserMoreActions')" data-testid="browser-downloads-more">
          <template #icon>
            <DesktopIcon aria-hidden="true" :component="MoreHorizontal20Regular" :size="17" />
          </template>
        </NButton>
      </ContentWindowDropdown>
    </header>
    <div v-if="failed" class="flex items-center justify-between gap-3 px-3 py-2 text-danger" role="status">
      {{ t('desktop.context.browserDownloadsFailed') }}
      <NButton size="small" quaternary @click="emit('retry')">
        {{ t('desktop.context.retry') }}
      </NButton>
    </div>
    <div v-else-if="!items?.length" class="flex items-center justify-center gap-2 px-4 py-5 text-muted" role="status">
      <DesktopIcon aria-hidden="true" :component="ArrowDownload20Regular" :size="18" />
      {{ t(items ? 'desktop.context.browserDownloadsEmpty' : 'desktop.context.browserDownloadsLoading') }}
    </div>
    <ul v-else class="m-0 max-h-[clamp(6rem,100vh_-_9rem,25rem)] list-none overflow-y-auto overscroll-contain p-1 [scrollbar-width:thin] [scrollbar-color:var(--buddy-border-strong)_transparent]">
      <DesktopBrowserDownloadRow
        v-for="item in items" :key="item.id" :item="item" :pending="pending.has(item.id)" :language="language"
        @action="emit('action', item.id, $event)"
      />
    </ul>
  </section>
</template>
