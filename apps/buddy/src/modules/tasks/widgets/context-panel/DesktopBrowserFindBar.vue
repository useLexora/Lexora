<script setup lang="ts">
import type { DesktopBrowserApi, DesktopBrowserState } from '@buddy-electron/shared/desktopApi'
import type { BrowserFindResult, BrowserPageCommand } from '@buddy-shared/browser/browserPageTools'
import type { InputInst } from 'naive-ui'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { browserPageCommand } from '@buddy-shared/browser/browserPageTools'
import { ChevronDown16Regular, ChevronUp16Regular, Dismiss16Regular } from '@vicons/fluent'
import { NButton, NInput, useMessage } from 'naive-ui'
import { nextTick, onScopeDispose, shallowRef, useTemplateRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'

const props = defineProps<{
  api: Pick<DesktopBrowserApi, 'findInPage' | 'onPageShortcut'>
  state: DesktopBrowserState
  language: BuddyLocale
}>()
const emit = defineEmits<{ address: [], reload: [] }>()
const { t } = useBuddyI18n(() => props.language)
const message = useMessage()
const input = useTemplateRef<InputInst>('input')
const opened = shallowRef(false)
const text = shallowRef('')
const count = shallowRef<BrowserFindResult | null>(null)
const page = { sessionId: props.state.sessionId, pageId: props.state.pageId, documentVersion: props.state.documentVersion ?? 0 }
let revision = 0

function close(focus = true) {
  if (!opened.value)
    return
  revision++
  opened.value = false
  text.value = ''
  count.value = null
  void props.api.findInPage({ ...page, action: focus ? 'close' : 'dismiss' }).catch(() => {})
}

async function show() {
  if (props.state.status !== 'ready')
    return
  if (!opened.value) {
    opened.value = true
    const current = ++revision
    try {
      await props.api.findInPage({ ...page, action: 'open' })
    }
    catch {
      if (revision === current) {
        close(false)
        message.error(t('desktop.context.browserFindFailed'))
      }
      return
    }
  }
  await nextTick()
  input.value?.focus()
  input.value?.select()
}

async function search(action: 'search' | 'next' | 'previous', value = text.value) {
  if (!opened.value)
    return
  text.value = value
  if (action === 'search')
    count.value = null
  const current = ++revision
  try {
    const result = await props.api.findInPage(value ? { ...page, action, text: value } : { ...page, action: 'clear' })
    if (revision === current)
      count.value = result
  }
  catch {
    if (revision === current) {
      close(false)
      message.error(t('desktop.context.browserFindFailed'))
    }
  }
}

function command(action: BrowserPageCommand) {
  switch (action) {
    case 'find': return void show()
    case 'close-find': return close()
    case 'find-next': return void search('next')
    case 'find-previous': return void search('previous')
    case 'address': return emit('address')
    case 'reload':
      if (props.state.url !== 'about:blank')
        emit('reload')
  }
}

function keydown(event: KeyboardEvent) {
  if (event.defaultPrevented || event.isComposing)
    return
  const action = browserPageCommand(event.key, {
    control: event.ctrlKey,
    meta: event.metaKey,
    shift: event.shiftKey,
    alt: event.altKey,
    isComposing: event.isComposing,
  }, opened.value)
  if (!action)
    return
  event.preventDefault()
  event.stopPropagation()
  if (!event.repeat)
    command(action)
}

function enter(event: KeyboardEvent) {
  if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey)
    return
  event.preventDefault()
  event.stopPropagation()
  void search(event.shiftKey ? 'previous' : 'next')
}

const unsubscribe = props.api.onPageShortcut?.((event) => {
  if (event.sessionId === page.sessionId && event.pageId === page.pageId)
    command(event.command)
})
watch(() => props.state.status !== 'ready' || props.state.controller !== 'human' || props.state.workState === 'working', (unavailable) => {
  if (unavailable)
    close(false)
})
onScopeDispose(() => {
  unsubscribe?.()
  close(false)
})
defineExpose({ show, keydown })
</script>

<template>
  <div
    v-if="opened" role="search" :aria-label="t('desktop.context.browserFind')" data-testid="browser-find-bar"
    class="flex flex-none items-center gap-1 bg-surface px-2 pb-1.5" @keydown="keydown"
  >
    <NInput
      ref="input" class="min-w-0 flex-1" size="small" :value="text" :maxlength="2048" :placeholder="t('desktop.context.browserFind')"
      :input-props="{ 'aria-label': t('desktop.context.browserFind'), 'autocomplete': 'off', 'spellcheck': false }"
      @update:value="search('search', $event)" @keydown.enter="enter"
    />
    <span role="status" class="flex-none text-[12px] text-muted tabular-nums" :class="{ 'text-danger-text': count?.matches === 0 }">
      {{ count ? `${count.active}/${count.matches}` : '' }}
    </span>
    <NButton quaternary size="small" class="buddy-icon-button" :disabled="!text" :aria-label="t('desktop.context.browserFindPrevious')" @click="search('previous')">
      <DesktopIcon :component="ChevronUp16Regular" />
    </NButton>
    <NButton quaternary size="small" class="buddy-icon-button" :disabled="!text" :aria-label="t('desktop.context.browserFindNext')" @click="search('next')">
      <DesktopIcon :component="ChevronDown16Regular" />
    </NButton>
    <NButton quaternary size="small" class="buddy-icon-button" :aria-label="t('desktop.context.browserFindClose')" @click="close()">
      <DesktopIcon :component="Dismiss16Regular" />
    </NButton>
  </div>
</template>
