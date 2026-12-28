<script setup lang="ts">
import type { LocalAttachment } from '@buddy-shared/conversation/attachmentApi'

import type { BuddyLocale } from '@/i18n/buddyI18n'
import { useBuddyI18n } from '@/i18n/buddyI18n'

const props = defineProps<{
  attachment: Pick<LocalAttachment, 'name'> & { path?: string | null }
  imageLabel?: string
  language: BuddyLocale
  resourceId: string
}>()

const emit = defineEmits<{
  locate: [resourceId: string]
}>()

const { t } = useBuddyI18n(() => props.language)
const displayName = () => props.imageLabel ?? props.attachment.name
const fullPathTitle = () => {
  const path = props.attachment.path?.trim()
  return path || displayName()
}
</script>

<template>
  <a
    class="buddy-chat-resource-reference decoration-none"
    :href="`#buddy-resource-${resourceId}`"
    :title="fullPathTitle()"
    :aria-label="t('desktop.chat.locateAttachment', { name: displayName() })"
    :data-resource-id="resourceId"
    @click.prevent="emit('locate', resourceId)"
  >{{ imageLabel ?? `@${attachment.name}` }}</a>
</template>

<style scoped lang="scss">
@use '@/shared/ui/highlight/inlineHighlightToken' as highlight;

.buddy-chat-resource-reference {
  @include highlight.inline-highlight-token;

  &:hover,
  &:focus-visible {
    --inline-wave-highlight-active: 1;
    outline: none;
  }
}

@media (prefers-reduced-motion: reduce) {
  .buddy-chat-resource-reference {
    transition: none;
  }
}
</style>
