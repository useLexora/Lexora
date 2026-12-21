<script setup lang="ts">
import type { BrowserTabOverviewEntry } from '../../state/context-panel/useBrowserTabOverview'
import type { TaskResourcePanel } from '../../state/context-panel/useTaskResourcePanel'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import type { DesktopBrowserGuestSurfaceHost } from '@/platform/browser/browserGuestSurface'
import { NButton, NInput, NScrollbar } from 'naive-ui'
import { computed, nextTick, shallowRef, useId, useTemplateRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { ContentWindowModal } from '@/platform/desktop/contentWindowOverlays'
import { useBrowserTabOverview } from '../../state/context-panel/useBrowserTabOverview'

const props = defineProps<{
  panel: TaskResourcePanel
  guests: DesktopBrowserGuestSurfaceHost
  language: BuddyLocale
}>()
const emit = defineEmits<{ dismiss: [] }>()
const { t } = useBuddyI18n(() => props.language)
const { tabs, locate, canConfirm, close } = useBrowserTabOverview(props.panel, props.guests, t)
const heading = useId()
const query = shallowRef('')
const busy = shallowRef(false)
const failure = shallowRef('')
const pending = shallowRef<BrowserTabOverviewEntry>()
const cancelButton = useTemplateRef<InstanceType<typeof NButton>>('cancelButton')
const filtered = computed(() => {
  const search = query.value.trim().toLowerCase()
  return search ? tabs.value.filter(tab => [tab.title, tab.host, tab.owner].some(value => value.toLowerCase().includes(search))) : tabs.value
})

function confirm(tab: BrowserTabOverviewEntry) {
  failure.value = ''
  pending.value = tab
  void nextTick(() => cancelButton.value?.$el.focus({ preventScroll: true }))
}
function dismiss() {
  if (busy.value)
    return
  if (pending.value)
    pending.value = undefined
  else
    emit('dismiss')
}
async function run(action: 'locate' | 'close', tab: BrowserTabOverviewEntry) {
  if (busy.value)
    return
  busy.value = true
  failure.value = ''
  const execute = action === 'locate' ? locate : close
  const success = await execute(tab).catch(() => false)
  pending.value = undefined
  busy.value = false
  if (!success)
    failure.value = t(action === 'locate' ? 'desktop.context.browserTabsLocateFailed' : 'desktop.context.browserTabsCloseFailed')
  else if (action === 'locate')
    emit('dismiss')
}
</script>

<template>
  <ContentWindowModal
    show preset="card" :aria-labelledby="heading" :style="{ width: 'min(680px, calc(100vw - 2rem))' }"
    :closable="!busy" :mask-closable="!busy" :close-on-esc="!busy" @update:show="!$event && dismiss()"
  >
    <template #header>
      <span :id="heading">{{ pending ? t('desktop.context.closeCurrent') : t('desktop.context.browserTabsOverview', { count: tabs.length }) }}</span>
    </template>
    <div v-if="pending" data-testid="browser-tab-confirm">
      <template v-if="canConfirm(pending)">
        <div class="break-words font-600 text-fg" dir="auto">
          {{ pending.title }}
        </div>
        <div class="mt-1 break-words text-[13px] text-muted" dir="auto">
          {{ pending.owner }}
        </div>
        <p class="mb-0 mt-4">
          {{ t('desktop.context.browserTabsCloseConfirm') }}
        </p>
      </template>
      <p v-else-if="!busy" role="alert" class="m-0 text-muted">
        {{ t('desktop.context.browserTabsChanged') }}
      </p>
      <div class="mt-5 flex justify-end gap-2">
        <NButton ref="cancelButton" :disabled="busy" @click="dismiss">
          {{ t('common.cancel') }}
        </NButton>
        <NButton type="error" :loading="busy" :disabled="busy || !canConfirm(pending)" @click="pending && run('close', pending)">
          {{ t('desktop.context.closeCurrent') }}
        </NButton>
      </div>
    </div>
    <div v-else data-testid="browser-tab-overview">
      <NInput
        v-model:value="query" clearable :placeholder="t('desktop.context.browserTabsSearch')"
        :input-props="{ 'aria-label': t('desktop.context.browserTabsSearch') }"
      />
      <p v-if="failure" class="mb-0 mt-3 text-[13px] text-danger" role="alert">
        {{ failure }}
      </p>
      <NScrollbar class="mt-2 max-h-[min(480px,_58vh)]" container-class="overscroll-contain">
        <ul class="m-0 list-none p-0 pr-3">
          <li v-for="(tab, index) in filtered" :key="tab.sessionId" class="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-b-solid border-border py-3 last:border-b-0">
            <div :id="`${heading}-${index}`" class="min-w-0 flex-[1_1_14rem]">
              <div class="truncate text-[14px] font-600 text-fg" dir="auto">
                {{ tab.title }}
              </div>
              <div class="mt-1 flex min-w-0 items-center gap-2 text-[13px] text-muted">
                <span class="truncate" dir="auto">{{ tab.owner }}</span>
                <span v-if="tab.host && tab.host !== tab.title" class="max-w-1/2 truncate" dir="ltr">{{ tab.host }}</span>
              </div>
              <div class="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-[12px] text-muted">
                <span :class="{ 'text-accent-text': tab.working }">{{ tab.control }}</span>
                <span>{{ t(tab.active ? 'desktop.context.browserTabsVisible' : 'desktop.context.browserTabsBackground') }}</span>
                <span v-if="tab.location === 'window'">{{ t('desktop.context.browserInSeparateWindow') }}</span>
                <span v-else-if="tab.group !== 'main'">{{ t('desktop.context.windowTitle') }}</span>
                <span v-if="tab.pinned">{{ t('desktop.context.browserTabsPinned') }}</span>
                <span v-if="tab.devToolsOpen">{{ t('desktop.context.browserDevTools') }}</span>
              </div>
            </div>
            <div class="ml-auto flex items-center gap-2">
              <NButton size="small" :disabled="busy || tab.moving || tab.location === 'loading'" :aria-describedby="`${heading}-${index}`" @click="run('locate', tab)">
                {{ t(tab.hiddenIndependent ? 'desktop.context.detachPanel' : 'desktop.context.browserTabsLocate') }}
              </NButton>
              <NButton size="small" quaternary :disabled="busy || !tab.canClose" :aria-describedby="`${heading}-${index}`" @click="confirm(tab)">
                {{ t('desktop.context.close') }}
              </NButton>
            </div>
          </li>
        </ul>
        <p v-if="!filtered.length" role="status" class="my-6 text-center text-muted">
          {{ t(tabs.length ? 'desktop.context.browserTabsNotFound' : 'desktop.context.browserTabsEmpty') }}
        </p>
      </NScrollbar>
    </div>
  </ContentWindowModal>
</template>
