<script setup lang="ts">
import type { ReaderMessage } from './readerProtocol'
import { computed } from 'vue'

const props = defineProps<{ resource: ReaderMessage['resources'][number] }>()
const emit = defineEmits<{ open: [options?: true] }>()
const card = computed(() => props.resource.fileCard ?? { title: props.resource.name, format: 'FILE', tone: 'other' })
const titleParts = computed(() => {
  const chars = Array.from(card.value.title)
  return chars.length > 4 ? [chars.slice(0, -2).join(''), chars.slice(-2).join('')] : [card.value.title]
})
</script>

<template>
  <button
    type="button" class="message-file" :data-tone="card.tone" :disabled="!resource.available"
    :aria-label="[resource.name, resource.description].filter(Boolean).join(' · ')"
    @click="emit('open')" @contextmenu.stop.prevent="resource.available && emit('open', true)"
  >
    <span class="format-panel" aria-hidden="true">
      <span class="format-sheet" :class="{ narrow: card.format.length > 4 }">{{ card.format }}</span>
    </span>
    <span class="file-title" aria-hidden="true">
      <span>{{ titleParts[0] }}</span><span v-if="titleParts[1]">{{ titleParts[1] }}</span>
    </span>
  </button>
</template>

<style scoped lang="scss">
.message-file {
  --ink: var(--reader-muted);
  --tint: var(--buddy-surface-subtle);
  --lettering: var(--reader-panel);
  display: grid;
  grid-template-rows: 1fr 29px;
  padding: 0;
  border: 1px solid var(--reader-border);
  background: var(--reader-panel);
  color: var(--buddy-text-primary);
}
[data-tone="pdf"] {
  --ink: var(--buddy-status-danger-text);
  --tint: var(--buddy-status-danger-surface);
}
[data-tone="sheet"] {
  --ink: var(--buddy-status-success-text);
  --tint: var(--buddy-status-success-surface);
}
[data-tone="document"] {
  --ink: var(--buddy-accent-solid);
  --lettering: var(--buddy-text-on-accent);
  --tint: var(--buddy-accent-surface);
}
[data-tone="slides"] {
  --ink: var(--buddy-status-warning-text);
  --tint: var(--buddy-status-warning-surface);
}
.message-file:active {
  opacity: .8;
}
.format-panel {
  display: grid;
  place-items: center;
  min-width: 0;
  background: var(--tint);
}
.format-sheet {
  position: relative;
  display: grid;
  place-items: center;
  width: 36px;
  height: 40px;
  padding-top: 5px;
  background: var(--ink);
  color: var(--lettering);
  font: 700 11px/1 system-ui, sans-serif;
  white-space: nowrap;
  letter-spacing: -.3px;
  border-radius: 4px;
  clip-path: polygon(0 0, 25px 0, 100% 11px, 100% 100%, 0 100%);
}
.format-sheet::before {
  content: "";
  position: absolute;
  top: 0;
  right: 0;
  width: 11px;
  height: 11px;
  background: currentColor;
  opacity: .45;
  border-bottom-left-radius: 3px;
}
.format-sheet.narrow {
  font-size: 8.5px;
}
.file-title {
  display: flex;
  align-items: center;
  justify-content: center;
  min-width: 0;
  padding: 0 5px;
  font-size: clamp(12px, .8em, 16px);
  line-height: 1.3;
  font-weight: 500;
  white-space: nowrap;
}
.file-title > :first-child {
  overflow: hidden;
  text-overflow: ellipsis;
}
.file-title > :last-child:not(:first-child) {
  flex: none;
}
</style>
