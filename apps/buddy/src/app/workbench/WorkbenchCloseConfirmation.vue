<script setup lang="ts">
import type { CloseConfirmation } from './closeConfirmation'
import { NButton } from 'naive-ui'
import { onScopeDispose, shallowRef } from 'vue'
import { ContentWindowModal } from '@/platform/desktop/contentWindowOverlays'

const props = defineProps<{ prompt: CloseConfirmation }>()
const busy = shallowRef(false)
const cancel = () => props.prompt.finish(false)
onScopeDispose(cancel)
async function choose(choice: CloseConfirmation['choices'][number]) {
  if (busy.value)
    return
  busy.value = true
  try {
    if (await choice.accept?.() !== false)
      props.prompt.finish(true)
  }
  finally { busy.value = false }
}
</script>

<template>
  <ContentWindowModal :overlay="prompt.entry?.overlay" show preset="dialog" type="warning" :title="prompt.title" @close="cancel" @mask-click="cancel" @esc="cancel">
    <div class="max-h-[50vh] overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere]">
      {{ prompt.content }}
    </div>
    <template #action>
      <NButton size="small" @click="cancel">
        {{ prompt.cancel }}
      </NButton>
      <NButton v-for="choice in prompt.choices" :key="choice.label" size="small" :type="choice.type" :disabled="busy" @click="choose(choice)">
        {{ choice.label }}
      </NButton>
    </template>
  </ContentWindowModal>
</template>
