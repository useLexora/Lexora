<script setup lang="ts">
import type { BuddyLocale } from '@/i18n/buddyI18n'
import type { BrowserPresentationLocation } from '@/platform/browser/useBrowserPresentationLocations'
import { NButton } from 'naive-ui'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import { DetachWindowIcon } from '@/shared/ui/icon/windowTransferIcons'

const props = defineProps<{
  location: Exclude<BrowserPresentationLocation, 'main'>
  language: BuddyLocale
  label: string
  busy: boolean
}>()
const emit = defineEmits<{ focusWindow: [], retry: [] }>()
const { t } = useBuddyI18n(() => props.language)
</script>

<template>
  <section class="flex min-h-0 min-w-0 flex-1 overflow-auto bg-surface p-4 text-center">
    <div class="m-auto flex min-w-0 max-w-full flex-col items-center gap-3" :data-testid="location === 'window' ? 'browser-detached-anchor' : undefined">
      <template v-if="location === 'window'">
        <DesktopIcon :component="DetachWindowIcon" :size="32" class="text-muted" aria-hidden="true" />
        <h2 class="m-0 text-[15px] font-600 text-fg">
          {{ t('desktop.context.browserInSeparateWindow') }}
        </h2>
        <p class="m-0 max-w-full break-words text-[13px] text-muted">
          {{ label }}
        </p>
        <NButton size="small" type="primary" :disabled="busy" data-testid="browser-focus-window" @click="emit('focusWindow')">
          {{ t('desktop.context.browserFocusWindow') }}
        </NButton>
      </template>
      <template v-else-if="location === 'error'">
        <p class="m-0 text-[13px] text-muted" role="alert">
          {{ t('desktop.context.browserLocationFailed') }}
        </p>
        <NButton size="small" @click="emit('retry')">
          {{ t('desktop.context.retry') }}
        </NButton>
      </template>
      <p v-else class="m-0 text-[13px] text-muted" role="status">
        {{ t('desktop.context.browserLoading') }}
      </p>
    </div>
  </section>
</template>
