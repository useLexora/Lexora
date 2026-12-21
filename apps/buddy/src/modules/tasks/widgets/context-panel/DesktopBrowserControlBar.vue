<script setup lang="ts">
import type { DesktopBrowserState } from '@buddy-electron/shared/desktopApi'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { Checkmark16Regular } from '@vicons/fluent'
import { computed, useTemplateRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { ContentWindowTooltip } from '@/platform/desktop/contentWindowOverlays'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'

const props = defineProps<{
  mode: NonNullable<DesktopBrowserState['workState']> | 'password' | 'allowed'
  label: string
  pending: string
  language: BuddyLocale
}>()
const emit = defineEmits<{ change: [], collapse: [] }>()
const { t } = useBuddyI18n(() => props.language)
const action = useTemplateRef<HTMLButtonElement>('action')
const manual = computed(() => props.mode === 'user_controlled')
const hint = computed(() => t(manual.value ? 'desktop.context.browserReturnControlHint' : 'desktop.context.browserTakeControlHint'))
const actionLabel = computed(() => props.pending || t(manual.value ? 'desktop.context.browserReturnControl' : 'desktop.context.browserTakeControl'))
defineExpose({ focus: () => action.value?.focus({ preventScroll: true }) })
</script>

<template>
  <div
    class="flex flex-none flex-col min-w-0 max-h-full overflow-y-auto border-b-1 border-b-solid text-[12px]"
    :class="mode === 'working' ? 'bg-accent-subtle border-b-accent-border text-accent-on-surface' : 'bg-subtle border-b-border text-fg'"
    data-testid="browser-agent-control"
  >
    <div class="flex min-w-0 min-h-[1.9375rem] flex-none items-center gap-1 pl-3" :class="mode === 'password' ? 'pr-3' : 'pr-1'">
      <span class="flex min-w-0 flex-1 items-center gap-2 font-600">
        <DesktopIcon v-if="mode === 'allowed'" :component="Checkmark16Regular" :size="16" class="flex-none text-success" aria-hidden="true" />
        <span v-else class="relative w-[7px] h-[7px] flex-none rounded-full" :class="manual ? 'bg-muted' : 'bg-accent'" aria-hidden="true">
          <span v-if="mode === 'working'" class="absolute inset-[-3px] rounded-full bg-accent opacity-13" />
        </span>
        <span class="truncate">{{ label }}</span>
      </span>
      <template v-if="mode !== 'allowed'">
        <ContentWindowTooltip placement="top">
          <template #trigger>
            <button
              ref="action" type="button" class="h-6 flex-none rounded-icon cursor-pointer text-[12px] font-500 px-2.5 whitespace-nowrap disabled:cursor-wait disabled:opacity-70 ui-focus-ring"
              :class="mode === 'working' ? 'border-0 bg-accent text-on-accent hover:bg-accent-hover active:bg-accent-pressed' : 'border-1 border-solid border-border bg-raised text-accent-text hover:bg-hover'"
              :data-testid="manual ? 'browser-return-control' : 'browser-take-control'" :aria-description="hint" :aria-busy="!!pending" :disabled="!!pending"
              @click="emit('change')"
            >
              {{ actionLabel }}
            </button>
          </template>
          <span role="tooltip">{{ hint }}</span>
        </ContentWindowTooltip>
        <ContentWindowTooltip v-if="mode !== 'password'" placement="top">
          <template #trigger>
            <button
              type="button" class="grid w-6.5 h-6.5 flex-none place-items-center border-0 rounded-icon bg-transparent text-inherit cursor-pointer hover:bg-hover disabled:cursor-wait ui-focus-ring"
              data-testid="browser-collapse-control" aria-expanded="true" :aria-label="t('desktop.context.browserCollapseControl')" :disabled="!!pending" @click="emit('collapse')"
            >
              <DesktopIcon :size="16" aria-hidden="true">
                <svg viewBox="0 0 24 24" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.9" fill="none">
                  <path d="M5 5h14M7 16l5-5 5 5" />
                </svg>
              </DesktopIcon>
            </button>
          </template>
          <span role="tooltip">{{ t('desktop.context.browserCollapseControl') }}</span>
        </ContentWindowTooltip>
      </template>
    </div>
    <slot />
  </div>
</template>
