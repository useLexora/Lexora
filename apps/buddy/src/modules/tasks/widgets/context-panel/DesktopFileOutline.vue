<script setup lang="ts">
import type { FileSymbol } from './fileOutline'
import type { OutlinePanelState } from './outlinePinState'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import type { ResourceRef } from '@/workbench/common/workbench'
import { ChevronRight16Regular, ReOrderDotsVertical16Regular, TextBulletListTree16Regular } from '@vicons/fluent'
import { createReusableTemplate, useElementSize } from '@vueuse/core'
import { computed, nextTick, reactive, useTemplateRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { ContentWindowPopover, ContentWindowTooltip } from '@/platform/desktop/contentWindowOverlays'
import DesktopFileAction from '@/shared/ui/files/DesktopFileAction.vue'
import { isMarkdownFile } from '@/shared/ui/files/fileDocumentPresentation'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import { resourceKey } from '@/workbench/common/workbench'
import DesktopFileOutlineTree from './DesktopFileOutlineTree.vue'
import { pinnedOutline, setPinnedOutline } from './outlinePinState'

const props = defineProps<{ resource: ResourceRef, viewKey: string, host: HTMLElement | null, language: BuddyLocale }>()
const emit = defineEmits<{ jump: [location: Pick<FileSymbol, 'line' | 'column' | 'length'>] }>()
const { t } = useBuddyI18n(() => props.language)
const label = computed(() => t(isMarkdownFile(String(props.resource.data.path)) ? 'desktop.files.showOutline' : 'desktop.files.outline'))
const trigger = useTemplateRef<HTMLButtonElement>('trigger')
const popup = useTemplateRef<HTMLElement>('popup')
const floating = useTemplateRef<HTMLElement>('floating')
const [DefineContents, OutlineContents] = createReusableTemplate()
const key = computed(() => resourceKey(props.resource))
const transient = reactive<OutlinePanelState>({ expanded: false, opacity: 1 })
const pinned = computed(() => pinnedOutline(key.value))
const state = computed(() => pinned.value ?? transient)
const surface = computed(() => ({
  backgroundColor: `color-mix(in srgb, var(--buddy-surface-raised) ${state.value.opacity * 100}%, transparent)`,
}))
const { width, height } = useElementSize(floating, undefined, { box: 'border-box' })
const placement = computed(() => {
  const position = pinned.value?.position
  return {
    left: position ? `clamp(6px, ${position.left}px, 100% - ${width.value + 6}px)` : undefined,
    top: `clamp(6px, ${position?.top ?? 56}px, 100% - ${height.value + 6}px)`,
  }
})
let drag: { id: number, x: number, y: number } | undefined

function startDrag(event: PointerEvent) {
  const panel = floating.value
  if (event.button !== 0 || !panel)
    return
  event.preventDefault()
  const handle = event.currentTarget as HTMLElement
  handle.setPointerCapture(event.pointerId)
  drag = { id: event.pointerId, x: event.clientX - panel.offsetLeft, y: event.clientY - panel.offsetTop }
}

function move(event: PointerEvent) {
  if (drag?.id === event.pointerId && pinned.value)
    pinned.value.position = { left: event.clientX - drag.x, top: event.clientY - drag.y }
}

function close() {
  state.value.expanded = false
  trigger.value?.focus({ preventScroll: true })
}

function open() {
  state.value.expanded = true
  void nextTick(() => {
    const panel = floating.value ?? popup.value
    panel?.querySelector<HTMLElement>('[role=tree]')?.focus({ preventScroll: true })
  })
}

function togglePin() {
  if (pinned.value) {
    transient.opacity = pinned.value.opacity
    setPinnedOutline(key.value, null)
  }
  else {
    const rect = popup.value?.getBoundingClientRect()
    const bounds = props.host?.getBoundingClientRect()
    transient.expanded = false
    setPinnedOutline(key.value, {
      expanded: true,
      opacity: transient.opacity,
      position: rect && bounds ? { left: rect.left - bounds.left, top: rect.top - bounds.top } : undefined,
    })
  }
  open()
}

function updatePopup(show: boolean) {
  if (!show)
    transient.expanded = false
  else if (pinned.value?.expanded)
    close()
  else
    open()
}

function select({ line, column, length }: FileSymbol) {
  if (!pinned.value)
    close()
  emit('jump', { line, column, length })
}

function release() {
  transient.expanded = false
  setPinnedOutline(key.value, null)
}

defineExpose({ open })
</script>

<template>
  <DefineContents>
    <div class="flex items-center gap-1.5 pl-2 pr-1 py-1 text-muted">
      <div
        class="flex flex-1 min-w-0 items-center gap-1 py-1 select-none font-medium"
        :class="pinned ? 'cursor-grab active:cursor-grabbing touch-none' : 'pl-1'"
        @pointerdown="startDrag" @pointermove="move" @lostpointercapture="drag = undefined"
      >
        <DesktopIcon v-if="pinned" :component="ReOrderDotsVertical16Regular" :size="14" class="flex-none" aria-hidden="true" />
        <span class="truncate">{{ t('desktop.files.outline') }}</span>
      </div>
      <label class="inline-flex items-center gap-1.5 text-[11px]">
        <span class="file-outline__opacity-label">{{ t('desktop.files.outlineOpacity') }}</span>
        <input
          v-model.number="state.opacity" type="range" min="0.35" max="1" step="0.05" :aria-label="t('desktop.files.outlineOpacity')"
          class="file-outline__slider ui-focus-ring w-16 h-5 m-0 cursor-pointer rounded-micro appearance-none bg-transparent"
        >
      </label>
      <DesktopFileAction icon="windowPin" :size="18" :active="!!pinned" :label="t(pinned ? 'desktop.files.outlineUnpin' : 'desktop.files.outlinePin')" @click="togglePin" />
    </div>
    <DesktopFileOutlineTree :resource="resource" :view-key="viewKey" :language="language" @select="select" @close="release" />
  </DefineContents>
  <DesktopIcon :component="ChevronRight16Regular" :size="12" class="flex-none" aria-hidden="true" />
  <ContentWindowPopover
    :show="!pinned && transient.expanded" trigger="click" placement="bottom-start" :show-arrow="false" :animated="false"
    :style="surface" :theme-overrides="{ padding: '0' }" @update:show="updatePopup"
  >
    <template #trigger>
      <ContentWindowTooltip :show="state.expanded ? false : undefined" :delay="350" :animated="false" :keep-alive-on-hover="false">
        <template #trigger>
          <button
            ref="trigger" type="button" :aria-label="label" :aria-expanded="state.expanded" aria-haspopup="tree"
            class="ui-focus-ring inline-flex flex-none items-center justify-center w-[20px] h-[20px] p-0 bg-transparent text-muted border-0 rounded-micro cursor-pointer hover:(text-fg bg-hover) aria-expanded:(text-accent-text bg-selected)"
          >
            <DesktopIcon :component="TextBulletListTree16Regular" :size="16" aria-hidden="true" />
          </button>
        </template>
        {{ label }}
      </ContentWindowTooltip>
    </template>
    <div v-if="!pinned && transient.expanded" ref="popup" class="file-outline text-fg" @keydown.esc.stop.prevent="close">
      <OutlineContents />
    </div>
  </ContentWindowPopover>
  <Teleport v-if="pinned?.expanded && host" :to="host">
    <div
      ref="floating" class="file-outline file-outline--pinned absolute z-10 border-1 border-solid border-border shadow-overlay rounded-menu text-fg"
      :style="[surface, placement]" @keydown.esc.stop.prevent="close"
    >
      <OutlineContents />
    </div>
  </Teleport>
</template>

<style scoped lang="scss">
.file-outline {
  container-type: inline-size;
  width: min(300px, 100vw - 24px);
  font: 12px / 1.4 var(--buddy-font-ui);
}

.file-outline--pinned {
  box-sizing: border-box;
  width: min(100% - 12px, clamp(200px, 32%, 300px));
  max-height: calc(100% - 12px);
  right: 8px;
  overflow: auto;
}

.file-outline__slider {
  &::-webkit-slider-runnable-track {
    height: 3px;
    border-radius: 2px;
    background: linear-gradient(to right, var(--buddy-border-strong), var(--buddy-accent-text));
  }

  &::-webkit-slider-thumb {
    appearance: none;
    width: 11px;
    height: 11px;
    margin-top: -4px;
    border-radius: 50%;
    background: var(--buddy-accent-text);
    box-shadow: 0 0 0 1px var(--buddy-surface-raised);
  }
}

@container (max-width: 235px) {
  .file-outline__opacity-label {
    display: none;
  }
}
</style>
