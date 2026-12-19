<script setup lang="ts">
import type { ImagePreviewProps } from './imagePreviewChannel'
import { computed, watch } from 'vue'
import { ContentWindowModal } from '@/platform/desktop/contentWindowOverlays'
import { contentWindows } from '@/platform/desktop/contentWindows'
import { useContentWindowScope } from '@/platform/desktop/useContentWindowScope'
import BuddyImageViewer from './BuddyImageViewer.vue'
import { useImagePreviewSession } from './useImagePreviewSession'
import { useNativeImagePreview } from './useNativeImagePreview'

const props = defineProps<ImagePreviewProps>()
const native = window.lexoraDesktop?.window?.controls === 'windows-overlay'
const current = defineModel<number>('current', { default: 0 })
const show = defineModel<boolean>('show', { default: false })
const { ownerWindow } = useContentWindowScope()
const windowName = computed(() => contentWindows.windows.value.find(entry => entry.window === ownerWindow.value)?.nativeName)
const preview = useImagePreviewSession(props, current, show, windowName)
if (native)
  useNativeImagePreview(preview, current, show, windowName)
watch(() => props.items.length, (length) => {
  if (!length)
    show.value = false
  else if (current.value >= length)
    current.value = length - 1
})
</script>

<template>
  <ContentWindowModal v-if="!native" v-model:show="show" :auto-focus="false" :close-on-esc="true" :mask-closable="false">
    <BuddyImageViewer
      v-if="show && items.length"
      :view="preview.view.value" :perform="preview.perform"
      @retry="preview.retry"
      @select="current = $event"
      @close="show = false"
    />
  </ContentWindowModal>
</template>
