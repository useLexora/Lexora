<script setup lang="ts">
import type { ComponentPublicInstance } from 'vue'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import type { ChatPromptContextOption } from '@/modules/prompt-input'
import { BUDDY_ATTACHMENT_DIALOG_EXTENSIONS } from '@buddy-shared/conversation/attachmentPolicy'
import { Add20Regular, ArrowLeft16Regular, ArrowUpload20Regular, ChatMultiple20Regular } from '@vicons/fluent'
import { useEventListener } from '@vueuse/core'
import { NButton, NInput } from 'naive-ui'
import { nextTick, shallowRef, useTemplateRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { ContentWindowPopover } from '@/platform/desktop/contentWindowOverlays'
import { useContentWindowScope } from '@/platform/desktop/useContentWindowScope'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import ChatComposerSourcePicker from './ChatComposerSourcePicker.vue'

const props = defineProps<{
  copyLocalFiles?: boolean
  disabled: boolean
  language: BuddyLocale
  loading: boolean
  options: readonly ChatPromptContextOption[]
}>()
const emit = defineEmits<{
  attach: []
  copy: [files: File[]]
  query: [value: string]
  select: [option: ChatPromptContextOption]
}>()
const show = defineModel<boolean>('show', { required: true })
const { t } = useBuddyI18n(() => props.language)
const sourceMenuView = shallowRef<'menu' | 'files'>('menu')
const sourcePickerQuery = shallowRef('')
const sourcePopoverThemeOverrides = { padding: '8px' } as const
const sourceTrigger = useTemplateRef<ComponentPublicInstance>('sourceTrigger')
const copyInput = useTemplateRef<HTMLInputElement>('copyInput')
const copyFormats = BUDDY_ATTACHMENT_DIALOG_EXTENSIONS.map(extension => `.${extension}`).join(',')

watch(show, (visible) => {
  sourceMenuView.value = 'menu'
  if (visible)
    sourcePickerQuery.value = ''
})
useEventListener(useContentWindowScope().ownerDocument, 'keydown', handleDocumentKeydown)

function chooseLocalFiles() {
  if (props.disabled)
    return
  show.value = false
  if (props.copyLocalFiles)
    copyInput.value?.click()
  else
    emit('attach')
}

function attachCopies() {
  const input = copyInput.value
  if (!input)
    return
  const files = Array.from(input.files ?? [])
  input.value = ''
  if (props.copyLocalFiles && !props.disabled && files.length)
    emit('copy', files)
}

function openConversationFilePicker() {
  sourceMenuView.value = 'files'
  sourcePickerQuery.value = ''
  emit('query', '')
}

function handleSourceMenuVisibility(visible: boolean) {
  show.value = visible
}

function handleDocumentKeydown(event: KeyboardEvent) {
  if (event.key !== 'Escape' || !show.value)
    return

  event.preventDefault()
  show.value = false
  sourceMenuView.value = 'menu'
  sourcePickerQuery.value = ''
  void nextTick(() => {
    const trigger = sourceTrigger.value?.$el as HTMLButtonElement | undefined
    trigger?.focus()
  })
}
</script>

<template>
  <input
    v-if="copyLocalFiles" ref="copyInput" type="file" hidden multiple
    data-testid="composer-local-file-copy" :accept="copyFormats" :disabled="disabled" @change="attachCopies"
  >
  <ContentWindowPopover
    placement="top-start"
    :show="show"
    :show-arrow="false"
    :theme-overrides="sourcePopoverThemeOverrides"
    trigger="click"
    @update:show="handleSourceMenuVisibility"
  >
    <template #trigger="triggerProps">
      <NButton
        ref="sourceTrigger" v-bind="triggerProps"
        class="buddy-icon-button desktop-chat-composer__source-trigger"
        :class="{ 'is-open': show }"
        quaternary
        :aria-expanded="show"
        aria-haspopup="menu"
        :aria-label="t(show ? 'desktop.chat.closeAttachmentMenu' : 'desktop.chat.addAttachment')"
        :disabled="disabled"
      >
        <template #icon>
          <DesktopIcon class="desktop-chat-composer__source-trigger-icon" :component="Add20Regular" />
        </template>
      </NButton>
    </template>

    <div
      v-if="show"
      class="desktop-chat-composer__source-menu grid w-fit min-w-[min(8.5rem,_calc(100vw_-_2rem))] max-w-[min(13rem,_calc(100vw_-_2rem))] gap-[0.125rem] overflow-hidden"
      :class="{ 'is-files': sourceMenuView === 'files', 'is-copy': copyLocalFiles && sourceMenuView === 'menu' }"
    >
      <template v-if="sourceMenuView === 'menu'">
        <button
          class="desktop-chat-composer__source-action grid w-full grid-cols-[1.1rem_minmax(0,_1fr)] py-[0.36rem] px-[0.35rem] gap-x-2 text-[0.8rem] leading-[1.35]"
          type="button"
          @click="chooseLocalFiles"
        >
          <DesktopIcon class="desktop-chat-composer__source-action-icon" :component="ArrowUpload20Regular" />
          <span>{{ t(copyLocalFiles ? 'desktop.chat.addLocalFileCopy' : 'desktop.chat.addLocalFile') }}</span>
        </button>
        <p v-if="copyLocalFiles" class="mx-[0.35rem] mt-0 mb-1 text-xs leading-relaxed text-muted">
          {{ t('desktop.chat.localFileCopyHint') }}
        </p>
        <button
          class="desktop-chat-composer__source-action grid w-full grid-cols-[1.1rem_minmax(0,_1fr)] py-[0.36rem] px-[0.35rem] gap-x-2 text-[0.8rem] leading-[1.35]"
          type="button"
          @click="openConversationFilePicker"
        >
          <DesktopIcon class="desktop-chat-composer__source-action-icon" :component="ChatMultiple20Regular" />
          <span>{{ t('desktop.chat.selectConversationFile') }}</span>
        </button>
      </template>
      <template v-else>
        <div class="flex items-center">
          <button
            class="desktop-chat-composer__source-back py-1 px-[0.35rem] text-muted text-[0.75rem]"
            type="button"
            @click="sourceMenuView = 'menu'"
          >
            <DesktopIcon :component="ArrowLeft16Regular" />
            <span>{{ t('desktop.chat.sourcePickerBack') }}</span>
          </button>
        </div>
        <NInput
          v-model:value="sourcePickerQuery"
          clearable
          size="small"
          :placeholder="t('desktop.chat.sourcePickerSearch')"
          @update:value="emit('query', $event)"
        />
        <ChatComposerSourcePicker
          :accessible-label="t('desktop.chat.sourcePickerTitle')"
          :empty-label="t('desktop.chat.sourcePickerEmpty')"
          :files-only="true"
          :language="language"
          :loading="loading"
          :loading-label="t('desktop.chat.loadingContext')"
          :options="options"
          @select="emit('select', $event)"
        />
      </template>
    </div>
  </ContentWindowPopover>
</template>

<style scoped lang="scss">
.desktop-chat-composer__source-trigger {
  --n-height: var(--buddy-composer-control-height);

  width: var(--buddy-composer-control-height);
  min-width: var(--buddy-composer-control-height);
  height: var(--buddy-composer-control-height);
}

.desktop-chat-composer__source-trigger.is-open {
  background: var(--buddy-accent-surface-subtle);
  color: var(--buddy-text-strong);
}

.desktop-chat-composer__source-trigger-icon {
  transform-origin: center;
  transition: transform 150ms var(--buddy-motion-state-easing);
}

.desktop-chat-composer__source-trigger.is-open .desktop-chat-composer__source-trigger-icon {
  transform: rotate(45deg);
}

.desktop-chat-composer__source-menu {
  interpolate-size: allow-keywords;
  transition: width 160ms var(--buddy-motion-state-easing);

  &.is-copy {
    width: min(19rem, calc(100vw - 2rem));
    max-width: min(19rem, calc(100vw - 2rem));
  }

  &.is-files {
    width: min(22rem, calc(100vw - 2rem));
    min-width: min(22rem, calc(100vw - 2rem));
    max-width: min(22rem, calc(100vw - 2rem));
    gap: 0.35rem;
  }
}

.desktop-chat-composer__source-action,
.desktop-chat-composer__source-back {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  border: 0;
  border-radius: var(--buddy-menu-item-radius);
  background: transparent;
  color: var(--buddy-text-primary);
  cursor: pointer;
  font: inherit;
  text-align: left;
  white-space: nowrap;

  &:hover,
  &:focus-visible {
    background: var(--buddy-state-hover);
  }

  &:focus-visible {
    outline: 2px solid var(--buddy-focus-ring);
    outline-offset: -2px;
  }
}

.desktop-chat-composer__source-action-icon {
  flex: none;
  color: var(--buddy-text-secondary);
  font-size: 1.05rem;
}

@media (prefers-reduced-motion: reduce) {
  .desktop-chat-composer__source-trigger-icon,
  .desktop-chat-composer__source-menu {
    transition-duration: 0ms;
  }
}
</style>
