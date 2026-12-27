<script setup lang="ts">
import type { FileDocumentMode } from './fileDocumentPresentation'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import DesktopDocumentModes from './DesktopDocumentModes.vue'

defineProps<{ name: string, path?: string, detail?: string, modes: readonly FileDocumentMode[], markdownSource?: boolean, language: BuddyLocale, embedded?: boolean }>()
defineSlots<{ actions?: () => unknown }>()
const mode = defineModel<FileDocumentMode | null>({ required: true })
</script>

<template>
  <header class="desktop-document-toolbar flex min-w-0 min-h-[var(--buddy-context-toolbar-height)] box-border flex-none flex-col justify-center gap-0 py-0 px-[12px] border-b-1 border-b-solid border-b-border" :class="{ 'is-embedded': embedded }">
    <div class="desktop-document-toolbar__row">
      <strong v-if="!embedded" class="flex-1 min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-[12px] font-600 text-strong">{{ name }}</strong>
      <div class="desktop-document-toolbar__actions flex items-center justify-end gap-[6px]">
        <DesktopDocumentModes v-model="mode" :modes="modes" :markdown-source="markdownSource" :language="language" />
        <span v-if="$slots.actions && !embedded" class="desktop-document-toolbar__split" aria-hidden="true" />
        <slot name="actions" />
      </div>
    </div>
    <div v-if="path || detail" class="desktop-document-toolbar__metadata text-muted text-[10px] leading-[12px]">
      <span class="flex-1 min-w-0 overflow-hidden text-ellipsis whitespace-nowrap font-mono">{{ path }}</span>
      <span class="max-w-[55%] overflow-hidden text-ellipsis whitespace-nowrap">{{ detail }}</span>
    </div>
  </header>
</template>

<style scoped lang="scss">
.desktop-document-toolbar.is-embedded { flex: 1; min-height: 0; padding: 0; border: 0; }
.desktop-document-toolbar__row, .desktop-document-toolbar__metadata { display: flex; min-width: 0; align-items: center; gap: 10px; }
.desktop-document-toolbar__row { flex-wrap: wrap; row-gap: 4px; }
.desktop-document-toolbar__actions { flex: 0 1 auto; max-width: 100%; flex-wrap: wrap; }
.is-embedded .desktop-document-toolbar__actions { flex-wrap: nowrap; gap: 2px; }
.desktop-document-toolbar__split { flex: none; width: 1px; height: 16px; margin: 0 4px; background: var(--buddy-border-subtle); }
</style>
