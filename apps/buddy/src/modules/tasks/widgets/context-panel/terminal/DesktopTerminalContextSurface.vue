<script setup lang="ts">
import type { DesktopTerminalApi } from '@buddy-shared/terminal/desktopTerminal'
import type { TaskTerminalContextTab } from '../../../model/context-panel/taskContextPanel'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { computed, useTemplateRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { useTerminalViewport } from './useTerminalViewport'

const props = defineProps<{ tab: TaskTerminalContextTab, api: DesktopTerminalApi, language: BuddyLocale }>()
const { t } = useBuddyI18n(() => props.language)
const viewport = useTemplateRef<HTMLElement>('viewport')
const state = useTerminalViewport(viewport, props.api, props.tab.sessionId!, () => t('desktop.context.terminal'), !!props.tab.cwd)
const status = computed(() => {
  switch (state.value.kind) {
    case 'unavailable': return t('desktop.terminal.unavailable')
    case 'exited': return t('desktop.terminal.exited', { code: state.value.code })
    case 'error': return t('desktop.terminal.error', { reason: state.value.reason })
    default: return ''
  }
})
</script>

<template>
  <section class="flex min-w-0 flex-1 flex-col bg-[var(--buddy-terminal-background)]" data-testid="terminal-surface" :data-state="state.kind" :aria-busy="state.kind === 'connecting'">
    <div class="relative min-w-0 min-h-0 flex-1 overflow-hidden">
      <div ref="viewport" class="absolute inset-x-2 inset-y-2 overflow-hidden" data-testid="terminal-viewport" :inert="state.kind === 'unavailable'" @keydown.stop @keyup.stop />
    </div>
    <p v-if="status" class="m-0 px-3 py-2 text-xs break-words bg-surface border-t border-t-solid border-t-border" :class="state.kind === 'error' ? 'text-danger' : 'text-muted'" role="status" data-testid="terminal-status">
      {{ status }}
    </p>
  </section>
</template>
