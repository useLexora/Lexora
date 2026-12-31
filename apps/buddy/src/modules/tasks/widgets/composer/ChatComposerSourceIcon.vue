<script setup lang="ts">
import type { ChatPromptContextOption } from '@/modules/prompt-input'
import { Chat20Regular, ChatMultiple20Regular, Globe20Regular, TextQuote20Regular } from '@vicons/fluent'
import { BuddyAvatar } from '@/modules/buddies/ui'
import { FileIcon, FolderIcon } from '@/shared/ui/file-icon'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import SkillIcon from '@/shared/ui/icon/SkillIcon.vue'

defineProps<{ option: ChatPromptContextOption }>()
</script>

<template>
  <span
    class="chat-composer-source-picker__kind grid w-[1.35rem] h-[1.35rem] place-items-center rounded-micro bg-accent-surface text-accent-on-surface text-[0.75rem] font-700"
    :class="{
      'is-file': option.kind === 'file',
      'is-skill': option.kind === 'skill',
      'is-session': option.kind === 'sessionGroup' || option.kind === 'sessionReference',
      'is-actor': option.kind === 'actorReference',
    }"
  >
    <BuddyAvatar v-if="option.kind === 'actorReference'" :buddy-id="option.actorReference?.actorId" :src="option.avatar" class="w-[1.35rem] h-[1.35rem]" />
    <DesktopIcon v-else-if="option.kind === 'sessionGroup' && option.sessionScope?.spaceId === null" :component="ChatMultiple20Regular" :size="18" />
    <FolderIcon v-else-if="option.entryKind === 'directory' || option.kind === 'sessionGroup'" />
    <FileIcon v-else-if="option.kind === 'file'" :name="option.fileName ?? option.label" />
    <DesktopIcon v-else-if="option.kind === 'skill'" :component="SkillIcon" :size="14" />
    <DesktopIcon v-else-if="option.kind === 'sessionReference'" :component="Chat20Regular" :size="18" />
    <DesktopIcon v-else-if="option.kind === 'browser'" :component="Globe20Regular" :size="18" />
    <DesktopIcon v-else-if="option.kind === 'quoteReference'" :component="TextQuote20Regular" :size="18" />
    <template v-else>/</template>
  </span>
</template>

<style scoped lang="scss">
.chat-composer-source-picker__kind {
  &.is-file,
  &.is-actor,
  &.is-session {
    background: transparent;
  }

  &.is-skill {
    background: var(--buddy-accent-surface-subtle);
    color: var(--buddy-accent-text);
    border: 1px solid var(--buddy-accent-border);
  }

  :deep(.buddy-file-icon),
  :deep(.buddy-folder-icon) {
    width: 1.2rem;
    height: 1.2rem;
  }
}
</style>
