<script setup lang="ts">
import type { ImagePreviewProps } from './imagePreviewChannel'
import { watch } from 'vue'
import { ContentWindowModal } from '@/platform/desktop/contentWindowOverlays'
import BuddyImageViewer from './BuddyImageViewer.vue'
import { useNativeImagePreview } from './useNativeImagePreview'

const props = defineProps<ImagePreviewProps>()
const native = window.lexoraDesktop?.window?.controls === 'windows-overlay'
const current = defineModel<number>('current', { default: 0 })
const show = defineModel<boolean>('show', { default: false })
if (native)
  useNativeImagePreview(props, current, show)
watch(() => props.sources.length, (length) => {
  if (!length)
    show.value = false
})
</script>

<template>
  <ContentWindowModal v-if="!native" v-model:show="show" :auto-focus="false" :close-on-esc="true" :mask-closable="false">
    <BuddyImageViewer
      v-if="show && sources.length"
      v-model:current="current"
      :language="language" :sources="sources" :names="names" :reference-image="referenceImage" :referenced="referenced" :click-to-inspect="clickToInspect"
      @close="show = false"
    />
  </ContentWindowModal>
</template>
