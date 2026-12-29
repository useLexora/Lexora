<script setup lang="ts">
import type { InputInst } from 'naive-ui'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { ChevronDown16Regular, ChevronUp16Regular, Dismiss16Regular } from '@vicons/fluent'
import { NButton, NInput, NSpin } from 'naive-ui'
import { useTemplateRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'

const props = defineProps<{
  language: BuddyLocale
  label: string
  value: string
  maxlength: number
  count: { active: number, matches: number } | null
  pending?: boolean
}>()
const emit = defineEmits<{ 'update:value': [value: string], 'step': [direction: 'previous' | 'next'], 'close': [] }>()
const { t } = useBuddyI18n(() => props.language)
const input = useTemplateRef<InputInst>('input')

function focus() {
  input.value?.focus()
  input.value?.select()
}

function enter(event: KeyboardEvent) {
  if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey)
    return
  event.preventDefault()
  event.stopPropagation()
  emit('step', event.shiftKey ? 'previous' : 'next')
}

defineExpose({ focus })
</script>

<template>
  <div role="search" :aria-label="label" class="flex flex-none items-center gap-1">
    <NInput
      ref="input" class="min-w-0 flex-1" size="small" :value="value" :maxlength="maxlength" :placeholder="label"
      :input-props="{ 'aria-label': label, 'autocomplete': 'off', 'spellcheck': false }"
      @update:value="emit('update:value', $event)" @keydown.enter="enter"
    />
    <span role="status" class="flex flex-none items-center justify-center text-[12px] text-muted tabular-nums" :class="{ 'text-danger-text': count?.matches === 0 }">
      <NSpin v-if="pending" :size="14" />
      <template v-else-if="count">{{ count.active }}/{{ count.matches }}</template>
    </span>
    <NButton
      v-for="direction in ['previous', 'next'] as const" :key="direction" quaternary size="small" class="buddy-icon-button"
      :disabled="!value || count?.matches === 0 || pending"
      :aria-label="t(direction === 'previous' ? 'desktop.search.previous' : 'desktop.search.next')"
      :title="t(direction === 'previous' ? 'desktop.search.previous' : 'desktop.search.next')"
      @mousedown.prevent @click="emit('step', direction)"
    >
      <DesktopIcon :component="direction === 'previous' ? ChevronUp16Regular : ChevronDown16Regular" />
    </NButton>
    <NButton quaternary size="small" class="buddy-icon-button" :aria-label="t('desktop.search.close')" :title="t('desktop.search.close')" @mousedown.prevent @click="emit('close')">
      <DesktopIcon :component="Dismiss16Regular" />
    </NButton>
  </div>
</template>
