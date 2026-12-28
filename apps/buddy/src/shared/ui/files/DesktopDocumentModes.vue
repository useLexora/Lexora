<script setup lang="ts">
import type { FileDocumentMode } from './fileDocumentPresentation'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { Code16Regular, Eye16Regular } from '@vicons/fluent'
import { computed } from 'vue'
import { ContentWindowTooltip } from '@/platform/desktop/contentWindowOverlays'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'

const props = defineProps<{ modes: readonly FileDocumentMode[], markdownSource?: boolean, language: BuddyLocale }>()

const mode = defineModel<FileDocumentMode | null>({ required: true })
const icons = { preview: { component: Eye16Regular }, source: { component: Code16Regular }, edit: { name: 'edit' as const } }
const labels = computed(() => props.language === 'en-US'
  ? { preview: props.markdownSource ? 'Reading' : 'Preview', source: 'Source', edit: props.markdownSource ? 'Source' : 'Edit' }
  : { preview: props.markdownSource ? '阅读' : '预览', source: '源码', edit: props.markdownSource ? '源码' : '编辑' })
function navigate(event: KeyboardEvent, index: number) {
  const next = event.key === 'Home'
    ? 0
    : event.key === 'End'
      ? props.modes.length - 1
      : event.key === 'ArrowRight'
        ? (index + 1) % props.modes.length
        : event.key === 'ArrowLeft' ? (index + props.modes.length - 1) % props.modes.length : -1
  if (next < 0)
    return
  event.preventDefault()
  const group = (event.currentTarget as HTMLElement).parentElement
  const tab = group?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]
  tab?.focus()
  tab?.click()
}
</script>

<template>
  <div v-if="modes.length > 1" class="desktop-document-modes inline-flex flex-none gap-[2px] p-[2px] rounded-[6px] bg-subtle" role="tablist">
    <ContentWindowTooltip v-for="(item, index) in modes" :key="item" trigger="hover" :delay="350">
      <template #trigger>
        <button type="button" role="tab" :data-testid="`document-mode-${item}`" :aria-label="labels[item]" :aria-selected="mode === item" :tabindex="mode === item ? 0 : -1" :class="{ 'is-active': mode === item }" @click="mode = item" @keydown="navigate($event, index)">
          <DesktopIcon v-bind="icons[markdownSource && item === 'edit' ? 'source' : item]" :size="14" aria-hidden="true" />
        </button>
      </template>
      {{ labels[item] }}
    </ContentWindowTooltip>
  </div>
</template>

<style scoped lang="scss">
.desktop-document-modes > button { display: inline-grid; place-items: center; width: 20px; height: 20px; padding: 0; border: 0; border-radius: 4px; background: transparent; color: var(--buddy-text-secondary); cursor: pointer; }
.desktop-document-modes > button:hover { color: var(--buddy-text-strong); }
.desktop-document-modes > button.is-active { background: var(--buddy-surface-base); color: var(--buddy-text-strong); font-weight: 600; }
.desktop-document-modes > button:focus-visible { outline: 2px solid var(--buddy-focus-ring); outline-offset: -1px; }
</style>
