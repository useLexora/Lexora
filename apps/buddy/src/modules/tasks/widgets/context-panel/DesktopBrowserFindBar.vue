<script setup lang="ts">
import type { DesktopBrowserApi, DesktopBrowserState } from '@buddy-electron/shared/desktopApi'
import type { BrowserFindResult, BrowserPageCommand } from '@buddy-shared/browser/browserPageTools'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { browserPageCommand } from '@buddy-shared/browser/browserPageTools'
import { useMessage } from 'naive-ui'
import { nextTick, onScopeDispose, shallowRef, useTemplateRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopFindControls from '../DesktopFindControls.vue'

const props = defineProps<{
  api: Pick<DesktopBrowserApi, 'findInPage' | 'onPageShortcut'>
  state: DesktopBrowserState
  language: BuddyLocale
}>()
const emit = defineEmits<{ address: [], reload: [] }>()
const { t } = useBuddyI18n(() => props.language)
const message = useMessage()
const input = useTemplateRef<InstanceType<typeof DesktopFindControls>>('input')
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
  <DesktopFindControls
    v-if="opened" ref="input" data-testid="browser-find-bar" class="bg-surface px-2 pb-1.5"
    :language="language" :label="t('desktop.context.browserFind')" :value="text" :maxlength="2048" :count="count"
    @update:value="search('search', $event)" @step="search($event)" @close="close()" @keydown="keydown"
  />
</template>
