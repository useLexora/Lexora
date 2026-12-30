<script setup lang="ts">
import { NButton } from 'naive-ui'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { ContentWindowModal } from '@/platform/desktop/contentWindowOverlays'
import { useDesktopUi } from '@/shared/ui/desktopUiContext'

const props = defineProps<{
  title: string
  submitLabel?: string
  busy?: boolean
  disabled?: boolean
  danger?: boolean
  cancellable?: boolean
}>()
const emit = defineEmits<{ close: [], submit: [] }>()
const { language } = useDesktopUi()
const { t } = useBuddyI18n(language)

function submit() {
  if (props.submitLabel && !props.disabled && !props.busy)
    emit('submit')
}
</script>

<template>
  <ContentWindowModal
    show preset="card" :title="title" class="w-[min(490px,calc(100vw-2rem))] max-h-[calc(100vh-2rem)]"
    content-class="min-h-0 overflow-y-auto overscroll-contain" :mask-closable="false"
    :closable="!busy || cancellable" :close-on-esc="!busy || cancellable" @update:show="!$event && emit('close')"
  >
    <form class="grid gap-4 min-w-0 [overflow-wrap:anywhere]" autocomplete="off" @submit.prevent="submit">
      <slot />
      <div class="flex flex-wrap justify-end gap-2 pt-1">
        <NButton :disabled="busy && !cancellable" @click="emit('close')">
          {{ t('common.cancel') }}
        </NButton>
        <NButton v-if="submitLabel" attr-type="submit" :type="danger ? 'error' : 'primary'" :disabled="disabled || busy" :loading="busy">
          {{ submitLabel }}
        </NButton>
      </div>
    </form>
  </ContentWindowModal>
</template>
