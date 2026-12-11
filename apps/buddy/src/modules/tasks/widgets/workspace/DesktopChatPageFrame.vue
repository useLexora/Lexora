<script setup lang="ts">
import { useTemplateRef } from 'vue'

const element = useTemplateRef<HTMLElement>('element')
defineExpose({ element })
</script>

<template>
  <section ref="element" class="desktop-chat-page relative grid min-w-0 min-h-0 flex-1 overflow-hidden grid-cols-[minmax(0,_1fr)] grid-rows-[minmax(0,_1fr)_auto] bg-reading text-reading-fg" data-theme-surface="layout">
    <main class="desktop-chat-page__content [grid-area:content] flex min-w-0 min-h-0 flex-1 flex-col overflow-hidden">
      <slot name="content" />
    </main>
    <slot />
  </section>
</template>

<style scoped lang="scss">
.desktop-chat-page {
  grid-template-areas: 'content' 'composer';
  container: desktop-chat-page / inline-size;
}
.desktop-chat-page__content :deep(.desktop-chat-page__messages) {
  min-height: 0;
  flex: 1;
}
</style>
