<script setup lang="ts">
import type { DesktopTerminalApi } from '@buddy-shared/terminal/desktopTerminal'
import type { TaskTerminalContextTab } from '../../../model/context-panel/taskContextPanel'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { WindowConsole20Regular } from '@vicons/fluent'
import { NButton } from 'naive-ui'
import { useTemplateRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import { useTerminalViewport } from './useTerminalViewport'

const props = defineProps<{ tab: TaskTerminalContextTab, api: DesktopTerminalApi, language: BuddyLocale, restarting: boolean }>()
defineEmits<{ restart: [id: string] }>()
const { t } = useBuddyI18n(() => props.language)
const viewport = useTemplateRef<HTMLElement>('viewport')
const state = useTerminalViewport(viewport, props.api, props.tab.sessionId!, () => t('desktop.context.terminal'), !!props.tab.cwd)
</script>

<template>
  <section class="flex min-w-0 min-h-0 flex-1 flex-col bg-[var(--buddy-terminal-background)]" data-testid="terminal-surface" :data-state="state.kind" :aria-busy="state.kind === 'connecting' || restarting">
    <div v-if="state.kind === 'unavailable'" class="flex flex-1 min-h-0 overflow-auto bg-surface text-fg">
      <div class="m-auto min-w-0 max-w-90 flex flex-col items-center gap-3 px-5 py-6 text-center text-[13px] leading-relaxed [overflow-wrap:anywhere]">
        <DesktopIcon class="text-muted" :component="WindowConsole20Regular" :size="44" aria-hidden="true" />
        <h3 class="m-0 text-[16px] font-600" role="status" data-testid="terminal-status">
          {{ t('desktop.terminal.unavailable') }}
        </h3>
        <p class="m-0 text-muted">
          {{ t('desktop.terminal.restartHint') }}
        </p>
        <NButton type="primary" :loading="restarting" @click="$emit('restart', tab.id)">
          {{ t('desktop.terminal.restart') }}
        </NButton>
      </div>
    </div>
    <div v-else-if="state.kind === 'exited'" class="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs text-muted bg-surface border-b border-b-solid border-b-border">
      <span role="status" data-testid="terminal-status">{{ t('desktop.terminal.exited', { code: state.code }) }}</span>
      <NButton text type="primary" size="small" :loading="restarting" @click="$emit('restart', tab.id)">
        {{ t('desktop.terminal.restart') }}
      </NButton>
    </div>
    <div v-show="state.kind !== 'unavailable'" class="relative min-w-0 min-h-0 flex-1 overflow-hidden">
      <div ref="viewport" class="absolute inset-x-2 inset-y-2 overflow-hidden" data-testid="terminal-viewport" @keydown.stop @keyup.stop />
    </div>
    <p v-if="state.kind === 'error'" class="m-0 px-3 py-2 text-xs text-danger break-words bg-surface border-t border-t-solid border-t-border" role="status" data-testid="terminal-status">
      {{ t('desktop.terminal.error', { reason: state.reason }) }}
    </p>
  </section>
</template>
