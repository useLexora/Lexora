<script setup lang="ts">
import MessageAvatar from './MessageAvatar.vue'

defineProps<{ authorId: string | null, name: string }>()
</script>

<template>
  <div class="message-author">
    <MessageAvatar :author-id="authorId" />
    <span class="author-name">{{ name }}</span>
  </div>
</template>
