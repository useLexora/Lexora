<script setup lang="ts">
import type { ChatPromptContextOption } from '@/modules/prompt-input'
import { computed } from 'vue'
import { ContentWindowTooltip } from '@/platform/desktop/contentWindowOverlays'

const props = defineProps<{ option: ChatPromptContextOption }>()
const parts = computed(() => {
  const { label, kind } = props.option
  if ((kind !== 'sessionReference' && kind !== 'file') || label.length < 14)
    return { name: label }
  const characters = Array.from(label)
  return { name: characters.slice(0, -7).join(''), tail: characters.slice(-7).join('') }
})
</script>

<template>
  <span v-if="!option.path && !parts.tail" class="block truncate">{{ option.label }}</span>
  <ContentWindowTooltip v-else :delay="400" :style="{ maxWidth: 'min(36rem, 80vw)', overflowWrap: 'anywhere' }">
    <template #trigger>
      <span class="flex min-w-0 items-baseline whitespace-nowrap">
        <span class="truncate">{{ parts.name }}</span><span v-if="parts.tail" class="flex-none truncate max-w-[50%]" dir="rtl"><bdi dir="ltr">{{ parts.tail }}</bdi></span>
      </span>
    </template>
    {{ option.path ?? option.label }}
  </ContentWindowTooltip>
</template>
