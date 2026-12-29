<script setup lang="ts">
import type { ChatSearchPosition } from '../transcript/chatMessageViewport'
import type { ChatFindRequest } from './typing'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { useEventListener } from '@vueuse/core'
import { useMessage } from 'naive-ui'
import { computed, onMounted, useTemplateRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { useDelayedLoading } from '@/shared/ui/loading/useDelayedLoading'
import DesktopFindControls from '../DesktopFindControls.vue'
import { useTaskHistorySearch } from '../task-index/useTaskHistorySearch'
import { captureChatFindAnchor } from '../transcript/useChatSearchHighlight'

const props = defineProps<{ request: ChatFindRequest, root: HTMLElement | null, language: BuddyLocale }>()
const emit = defineEmits<{ close: [], reveal: [id: string, search: ChatSearchPosition] }>()
const { t } = useBuddyI18n(() => props.language)
const message = useMessage()
const controls = useTemplateRef<InstanceType<typeof DesktopFindControls>>('controls')
const previous = props.root?.ownerDocument.activeElement as HTMLElement | null
let anchor: ReturnType<typeof captureChatFindAnchor>
const { query, normalizedQuery, match, total, indexing, loading, failed, moveMatch, loadMore } = useTaskHistorySearch({
  show: () => true,
  conversation: () => props.request.scope,
  anchor: () => anchor,
  search: input => props.request.search(input),
})
const pending = computed(() => indexing.value || (loading.value && !match.value))
const showSpinner = useDelayedLoading(() => pending.value, 150)
const count = computed(() => normalizedQuery.value && !failed.value && !pending.value
  ? { active: match.value ? match.value.position + 1 : 0, matches: total.value }
  : null)
let controller: AbortController
watch(normalizedQuery, (_, __, cleanup) => {
  controller = new AbortController()
  cleanup(() => controller.abort())
}, { immediate: true, flush: 'sync' })
watch(match, (hit) => {
  if (hit)
    emit('reveal', hit.messageId, { query: normalizedQuery.value, index: hit.index, signal: controller.signal })
})
watch(failed, (value) => {
  if (value)
    message.warning(t('desktop.search.failed'))
})
function focus() {
  anchor = captureChatFindAnchor(props.root)
  controls.value?.focus()
}
onMounted(focus)
watch(() => props.request, focus, { flush: 'post' })

function close() {
  emit('close')
  if (previous?.isConnected && props.root?.contains(previous))
    previous.focus({ preventScroll: true })
}

function step(direction: 'previous' | 'next') {
  if (failed.value)
    void loadMore()
  else
    moveMatch(direction === 'previous' ? -1 : 1)
}

useEventListener(() => props.root, 'keydown', (event: KeyboardEvent) => {
  if (event.isComposing || event.defaultPrevented || event.altKey)
    return
  const mod = event.ctrlKey || event.metaKey
  const escape = !mod && !event.shiftKey && event.key === 'Escape'
  if (!escape && !(mod ? event.key.toLowerCase() === 'g' : event.key === 'F3'))
    return
  event.preventDefault()
  event.stopPropagation()
  if (escape)
    close()
  else
    step(event.shiftKey ? 'previous' : 'next')
})
</script>

<template>
  <DesktopFindControls
    ref="controls" v-model:value="query" :language="language" :label="t('desktop.search.inConversation')" :maxlength="200"
    class="desktop-chat-find self-end mr-4 my-1 w-[min(23rem,calc(100%_-_2rem))] box-border rounded-control border border-solid border-border bg-raised p-1.5 shadow-soft"
    :count="count" :pending="showSpinner" @step="step" @close="close"
  />
</template>

<style scoped lang="scss">
.desktop-chat-find :deep([role='status']) {
  min-width: 2.75rem;
}
</style>
