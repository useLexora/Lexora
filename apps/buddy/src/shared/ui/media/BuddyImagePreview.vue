<script setup lang="ts">
import type { ImagePreviewProps } from './imagePreviewChannel'
import { watch } from 'vue'
import { ContentWindowModal } from '@/platform/desktop/contentWindowOverlays'
import BuddyImageViewer from './BuddyImageViewer.vue'
import { useImagePreviewSession } from './useImagePreviewSession'
import { useNativeImagePreview } from './useNativeImagePreview'

const props = defineProps<ImagePreviewProps>()
const native = window.lexoraDesktop?.window?.controls === 'windows-overlay'
const current = defineModel<number>('current', { default: 0 })
const show = defineModel<boolean>('show', { default: false })
const { view, perform } = useImagePreviewSession(props, current, show)
if (native)
  useNativeImagePreview(view, perform, current, show)
watch(() => props.items.length, (length) => {
  if (!length)
    show.value = false
  else if (current.value >= length)
    current.value = length - 1
})
</script>

<template>
  <ContentWindowModal v-if="!native" v-model:show="show" :close-on-esc="true" :mask-closable="false">
    <BuddyImageViewer
      v-if="show && items.length"
      :view="view" :perform="perform"
      @select="current = $event"
      @close="show = false"
    />
  </ContentWindowModal>
</template>
