<script setup lang="ts">
import type { ContentWindow } from './contentWindows'
import { NDialogProvider, NMessageProvider } from 'naive-ui'
import { computed } from 'vue'
import ContentWindowTitleBar from './ContentWindowTitleBar.vue'
import { provideContentWindowScope } from './useContentWindowScope'

const props = defineProps<{ entry: ContentWindow | null, bodyOnly?: boolean }>()
provideContentWindowScope({
  ownerDocument: computed(() => props.entry?.root.ownerDocument ?? document),
  overlayTarget: computed(() => props.entry?.overlay),
})
const showTitleBar = computed(() => Boolean(!props.bodyOnly && props.entry && window.lexoraDesktop?.window))
</script>

<template>
  <NMessageProvider :to="entry?.overlay" placement="top" closable :duration="6000">
    <NDialogProvider :to="entry?.overlay">
      <ContentWindowTitleBar v-if="showTitleBar && entry" :entry="entry">
        <template v-if="$slots.title" #title>
          <slot name="title" />
        </template>
      </ContentWindowTitleBar>
      <slot />
    </NDialogProvider>
  </NMessageProvider>
</template>
