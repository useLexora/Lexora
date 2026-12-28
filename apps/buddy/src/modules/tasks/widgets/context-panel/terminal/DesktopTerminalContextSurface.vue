<script setup lang="ts">
import type { DesktopTerminalApi } from '@buddy-shared/terminal/desktopTerminal'
import type { TaskTerminalContextTab } from '../../../model/context-panel/taskContextPanel'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { useDialog } from 'naive-ui'
import { computed, shallowRef, useTemplateRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { useDesktopUi } from '@/shared/ui/desktopUiContext'
import {
  formatTerminalCommandInput,
  readTerminalCommandDragData,
  terminalCommandDropEffect,
} from './terminalCommandDrag'
import { useTerminalViewport } from './useTerminalViewport'

const props = defineProps<{ tab: TaskTerminalContextTab, api: DesktopTerminalApi, language: BuddyLocale }>()
const { t } = useBuddyI18n(() => props.language)
const { chat } = useDesktopUi()
const dialog = useDialog()
const viewport = useTemplateRef<HTMLElement>('viewport')
const state = useTerminalViewport(viewport, props.api, props.tab.sessionId, () => t('desktop.context.terminal'), !!props.tab.cwd)
const dropActive = shallowRef(false)
const status = computed(() => {
  switch (state.value.kind) {
    case 'unavailable': return t('desktop.terminal.unavailable')
    case 'exited': return t('desktop.terminal.exited', { code: state.value.code })
    case 'error': return t('desktop.terminal.error', { reason: state.value.reason })
    default: return ''
  }
})
const canAcceptDrop = computed(() => state.value.kind === 'ready')

function onDragOver(event: DragEvent) {
  if (!canAcceptDrop.value || terminalCommandDropEffect(event.dataTransfer) === 'none')
    return
  event.preventDefault()
  if (event.dataTransfer)
    event.dataTransfer.dropEffect = 'copy'
  dropActive.value = true
}

function onDragLeave(event: DragEvent) {
  const next = event.relatedTarget as Node | null
  if (next && (event.currentTarget as HTMLElement).contains(next))
    return
  dropActive.value = false
}

async function confirmDragExecution(command: string): Promise<boolean> {
  if (!chat.value.terminalDragRequiresApproval)
    return true
  return await new Promise((resolve) => {
    dialog.warning({
      title: t('desktop.terminal.dragApprovalTitle'),
      content: t('desktop.terminal.dragApprovalMessage', { command }),
      positiveText: t('desktop.terminal.dragApprovalConfirm'),
      negativeText: t('desktop.terminal.dragApprovalCancel'),
      onPositiveClick: () => resolve(true),
      onNegativeClick: () => resolve(false),
      onClose: () => resolve(false),
    })
  })
}

async function onDrop(event: DragEvent) {
  dropActive.value = false
  if (!canAcceptDrop.value)
    return
  const command = readTerminalCommandDragData(event.dataTransfer)
  if (!command)
    return
  event.preventDefault()
  if (!await confirmDragExecution(command))
    return
  const input = formatTerminalCommandInput(command)
  if (!input)
    return
  try {
    await props.api.write(props.tab.sessionId, input)
  }
  catch {
    dialog.error({ title: t('desktop.terminal.dragWriteFailed') })
  }
}
</script>

<template>
  <section
    class="desktop-terminal-context-surface flex min-w-0 flex-1 flex-col bg-[var(--buddy-terminal-background)]"
    data-testid="terminal-surface"
    :data-state="state.kind"
    :data-drop-active="dropActive || undefined"
    :aria-busy="state.kind === 'connecting'"
    @dragenter="onDragOver"
    @dragover="onDragOver"
    @dragleave="onDragLeave"
    @drop="onDrop"
  >
    <div class="relative min-w-0 min-h-0 flex-1 overflow-hidden">
      <div ref="viewport" class="absolute inset-x-2 inset-y-2 overflow-hidden" data-testid="terminal-viewport" :inert="state.kind === 'unavailable'" @keydown.stop @keyup.stop />
      <div
        v-if="dropActive && canAcceptDrop"
        class="desktop-terminal-context-surface__drop pointer-events-none absolute inset-2 z-2 grid place-items-center rounded-micro border-1 border-dashed border-accent bg-[color-mix(in_srgb,var(--buddy-accent-solid)_12%,transparent)] text-accent text-[12px]"
      >
        {{ t('desktop.terminal.dropToRun') }}
      </div>
    </div>
    <p v-if="status" class="m-0 px-3 py-2 text-xs break-words bg-surface border-t border-t-solid border-t-border" :class="state.kind === 'error' ? 'text-danger' : 'text-muted'" role="status" data-testid="terminal-status">
      {{ status }}
    </p>
  </section>
</template>
