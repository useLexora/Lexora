<script setup lang="ts">
import type { InputInst } from 'naive-ui'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { ChevronDown16Regular, ChevronUp16Regular, Dismiss16Regular } from '@vicons/fluent'
import { NButton, NInput } from 'naive-ui'
import { nextTick, useTemplateRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'

const props = defineProps<{
  language: BuddyLocale
  opened: boolean
  query: string
  active: number
  matches: number
}>()
const emit = defineEmits<{
  close: []
  search: [value: string]
  next: []
  previous: []
}>()
const { t } = useBuddyI18n(() => props.language)
const input = useTemplateRef<InputInst>('input')

watch(() => props.opened, async (opened) => {
  if (!opened)
    return
  await nextTick()
  input.value?.focus()
  input.value?.select()
}, { flush: 'post' })

function enter(event: KeyboardEvent) {
  if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey)
    return
  event.preventDefault()
  event.stopPropagation()
  emit(event.shiftKey ? 'previous' : 'next')
}

function keydown(event: KeyboardEvent) {
  if (event.defaultPrevented || event.isComposing)
    return
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    emit('close')
    return
  }
  if (event.key === 'F3' || ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'g')) {
    event.preventDefault()
    event.stopPropagation()
    emit(event.shiftKey ? 'previous' : 'next')
  }
}

function focus() {
  input.value?.focus()
  input.value?.select()
}

defineExpose({ focus })
</script>

<template>
  <div
    v-if="opened"
    role="search"
    :aria-label="t('desktop.chat.find')"
    data-testid="chat-find-bar"
    class="desktop-chat-find-bar flex flex-none items-center gap-1 border-b-1 border-b-solid border-b-border bg-surface px-3 py-1.5"
    @keydown="keydown"
  >
    <NInput
      ref="input"
      class="min-w-0 flex-1"
      size="small"
      :value="query"
      :maxlength="2048"
      :placeholder="t('desktop.chat.find')"
      :input-props="{ 'aria-label': t('desktop.chat.find'), 'autocomplete': 'off', 'spellcheck': false }"
      @update:value="emit('search', $event)"
      @keydown.enter="enter"
    />
    <span
      role="status"
      class="flex-none text-[12px] text-muted tabular-nums"
      :class="{ 'text-danger-text': query.trim() && matches === 0 }"
    >
      {{ query.trim() ? `${matches ? active + 1 : 0}/${matches}` : '' }}
    </span>
    <NButton quaternary size="small" class="buddy-icon-button" :disabled="!query.trim()" :aria-label="t('desktop.chat.findPrevious')" @click="emit('previous')">
      <DesktopIcon :component="ChevronUp16Regular" />
    </NButton>
    <NButton quaternary size="small" class="buddy-icon-button" :disabled="!query.trim()" :aria-label="t('desktop.chat.findNext')" @click="emit('next')">
      <DesktopIcon :component="ChevronDown16Regular" />
    </NButton>
    <NButton quaternary size="small" class="buddy-icon-button" :aria-label="t('desktop.chat.findClose')" @click="emit('close')">
      <DesktopIcon :component="Dismiss16Regular" />
    </NButton>
  </div>
</template>
