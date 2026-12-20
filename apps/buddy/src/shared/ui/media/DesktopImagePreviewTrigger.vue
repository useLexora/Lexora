<script setup lang="ts">
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { NSpin } from 'naive-ui'
import { shallowRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'

const props = defineProps<{ src: string, name: string, language: BuddyLocale }>()
const emit = defineEmits<{ error: [event: Event] }>()
const { t } = useBuddyI18n(() => props.language)
const loaded = shallowRef(false)
watch(() => props.src, () => {
  loaded.value = false
})
</script>

<template>
  <button
    type="button" class="grid max-w-full max-h-full place-items-center border-0 bg-transparent p-0 cursor-zoom-in focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-[3px]"
    aria-haspopup="dialog" :aria-label="t('desktop.imagePreview.open', { name })" :aria-busy="!loaded"
  >
    <img v-show="loaded" :key="src" class="max-w-full max-h-full object-contain" :src="src" :alt="name" decoding="async" @load="loaded = true" @error="emit('error', $event)">
    <NSpin v-if="!loaded" size="small" />
  </button>
</template>
