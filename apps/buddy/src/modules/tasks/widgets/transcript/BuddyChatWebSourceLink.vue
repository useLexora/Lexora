<script setup lang="ts">
defineProps<{
  url: string
  title: string
  host: string
}>()
</script>

<template>
  <a
    :href="url" rel="noreferrer noopener"
    class="group flex w-fit max-w-full items-baseline gap-2 text-accent-text no-underline focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-focus"
  >
    <bdi class="min-w-0 truncate text-[length:var(--buddy-chat-process-font-size)] group-hover:underline">{{ title || host }}</bdi>
    <span v-if="title && host && title !== host" class="min-w-0 truncate text-muted" dir="ltr">{{ host }}</span>
  </a>
</template>
