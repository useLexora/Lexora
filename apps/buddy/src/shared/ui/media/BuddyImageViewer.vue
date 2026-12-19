<script setup lang="ts">
import type { ImagePreviewProps } from './imagePreviewChannel'
import { Add24Regular, ArrowClockwise24Regular, ArrowCounterclockwise24Regular, ArrowDownload24Regular, ChevronLeft24Regular, ChevronRight24Regular, Copy24Regular, Dismiss24Regular, FullScreenMaximize24Regular, Subtract24Regular, TextQuote20Regular } from '@vicons/fluent'
import { NButton, NSpin, NTooltip } from 'naive-ui'
import { computed, onMounted, shallowRef, useTemplateRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import { useImagePreviewActions } from './useImagePreviewActions'
import { useImageViewer } from './useImageViewer'

const props = defineProps<ImagePreviewProps & {
  copySource?: (src: string, signal: AbortSignal) => Promise<void>
}>()
const emit = defineEmits<{ close: [] }>()
const current = defineModel<number>('current', { required: true })
const { t } = useBuddyI18n(() => props.language)
const root = useTemplateRef<HTMLElement>('root')
const stage = useTemplateRef<HTMLElement>('stage')
const index = computed(() => Math.max(0, Math.min(current.value, props.sources.length - 1)))
const source = computed(() => props.sources[index.value] ?? '')
const name = computed(() => props.names?.[index.value] || 'image.png')
const { ready, failed, ratio, dimensions, fit, originalSize, toggleSize, zoomIn, zoomOut, rotateLeft, rotateRight } = useImageViewer(stage, () => source.value, () => name.value)
const { busy, feedback, copy, save } = useImagePreviewActions(() => source.value, () => name.value, props.copySource)
const referencing = shallowRef(false)
const referencedSources = shallowRef<ReadonlySet<string>>(new Set())
const alreadyReferenced = computed(() => props.referenced || referencedSources.value.has(source.value))

async function referenceImage() {
  if (!props.referenceImage || referencing.value || alreadyReferenced.value)
    return
  const src = source.value
  referencing.value = true
  feedback.value = null
  try {
    if (!await props.referenceImage(index.value))
      throw new Error('Image reference is unavailable')
    referencedSources.value = new Set([...referencedSources.value, src])
    if (source.value === src)
      feedback.value = 'desktop.imagePreview.referenced'
  }
  catch {
    if (source.value === src)
      feedback.value = 'desktop.imagePreview.referenceFailed'
  }
  finally {
    referencing.value = false
  }
}
const transformControls = [
  { key: 'desktop.imagePreview.fit', icon: FullScreenMaximize24Regular, action: fit },
  { key: 'desktop.imagePreview.rotateLeft', icon: ArrowCounterclockwise24Regular, action: rotateLeft },
  { key: 'desktop.imagePreview.rotateRight', icon: ArrowClockwise24Regular, action: rotateRight },
] as const
const buttonTheme = {
  heightMedium: '32px',
  borderRadiusMedium: 'var(--buddy-radius-micro)',
  paddingMedium: '0 4px',
  textColor: 'var(--buddy-media-overlay-action)',
  opacityDisabled: '0.53',
  colorQuaternaryHover: 'var(--buddy-media-overlay-hover)',
  colorQuaternaryPressed: 'var(--buddy-media-overlay-divider)',
}
const actionTheme = {
  ...buttonTheme,
  fontSizeMedium: '13px',
  iconSizeMedium: '16px',
  iconMarginMedium: '5px',
  paddingMedium: '0 10px',
}
const saveTheme = {
  ...actionTheme,
  textColor: 'var(--buddy-media-overlay-accent)',
  colorQuaternary: 'color-mix(in srgb, var(--buddy-media-overlay-accent) 8%, transparent)',
}
const navigationTheme = {
  ...buttonTheme,
  heightMedium: '44px',
  colorQuaternary: 'var(--buddy-media-overlay-toolbar)',
  colorQuaternaryHover: 'color-mix(in srgb, var(--buddy-media-overlay-header) 88%, var(--buddy-media-overlay-text))',
  colorQuaternaryPressed: 'color-mix(in srgb, var(--buddy-media-overlay-header) 82%, var(--buddy-media-overlay-text))',
}

onMounted(() => root.value?.focus({ preventScroll: true }))

function navigate(delta: number) {
  current.value = Math.max(0, Math.min(index.value + delta, props.sources.length - 1))
  root.value?.focus({ preventScroll: true })
}

let press: PointerEvent | null = null

function startStagePress(event: PointerEvent) {
  press = props.clickToInspect && event.isPrimary && event.button === 0 ? event : null
}

function trackStagePress(event: PointerEvent) {
  if (press && Math.hypot(event.clientX - press.clientX, event.clientY - press.clientY) > 4)
    press = null
}

function clickStage(event: MouseEvent) {
  const start = press
  press = null
  if (!start || event.detail > 1 || event.target !== start.target)
    return
  if (event.target instanceof HTMLImageElement)
    toggleSize()
  else if (event.target instanceof Element && (event.target === stage.value || event.target.matches('.viewer-canvas, .viewer-container')))
    emit('close')
}

function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') {
    event.preventDefault()
    emit('close')
  }
  else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'c') {
    event.preventDefault()
    if (ready.value)
      void copy()
  }
  else if (!event.ctrlKey && !event.metaKey && !event.altKey) {
    const action = {
      'ArrowLeft': () => navigate(-1),
      'ArrowRight': () => navigate(1),
      '+': zoomIn,
      '=': zoomIn,
      '-': zoomOut,
      '0': fit,
    }[event.key]
    if (action) {
      event.preventDefault()
      action()
    }
  }
}
</script>

<template>
  <div
    ref="root"
    class="buddy-image-viewer grid w-screen h-screen box-border grid-rows-[auto_minmax(0,1fr)_auto] overflow-hidden outline-none"
    role="dialog" aria-modal="true" :aria-label="t('desktop.imagePreview.title')" tabindex="-1"
    @keydown.stop="onKeydown"
  >
    <header class="buddy-image-viewer__header flex h-[50px] min-w-0 items-center justify-between gap-4 pr-[14px] select-none font-sans">
      <div class="flex min-w-0 items-center gap-3 text-xs">
        <span class="truncate text-[13px] leading-5 font-medium">{{ name }}</span>
        <span v-if="sources.length > 1" class="shrink-0 tabular-nums" data-testid="image-preview-counter">{{ index + 1 }} / {{ sources.length }}</span>
        <span v-if="ready" class="buddy-image-viewer__dimensions hidden sm:inline shrink-0 pl-3 leading-[13px] tabular-nums">{{ dimensions.width }} × {{ dimensions.height }}</span>
      </div>
      <div class="buddy-image-viewer__actions flex shrink-0 items-center gap-1">
        <NButton v-if="props.referenceImage || referenced" quaternary :theme-overrides="actionTheme" :disabled="!ready || alreadyReferenced || referencing" :loading="referencing" @click="referenceImage">
          <template #icon>
            <DesktopIcon :component="TextQuote20Regular" />
          </template>
          <span class="max-sm:sr-only">{{ t(alreadyReferenced ? 'desktop.imagePreview.referenced' : 'desktop.imagePreview.reference') }}</span>
        </NButton>
        <NButton quaternary :theme-overrides="actionTheme" :disabled="!ready || busy" @click="copy">
          <template #icon>
            <DesktopIcon :component="Copy24Regular" />
          </template>
          <span class="max-sm:sr-only">{{ t('desktop.imagePreview.copy') }}</span>
        </NButton>
        <NButton quaternary :theme-overrides="saveTheme" :disabled="busy" @click="save">
          <template #icon>
            <DesktopIcon :component="ArrowDownload24Regular" />
          </template>
          <span class="max-sm:sr-only">{{ t('desktop.imagePreview.save') }}</span>
        </NButton>
        <span class="buddy-image-viewer__divider mx-1 h-4 w-px" aria-hidden="true" />
        <NTooltip>
          <template #trigger>
            <NButton class="buddy-icon-button" quaternary :theme-overrides="buttonTheme" :aria-label="t('desktop.imagePreview.close')" @click="emit('close')">
              <template #icon>
                <DesktopIcon :component="Dismiss24Regular" />
              </template>
            </NButton>
          </template>
          {{ t('desktop.imagePreview.close') }} · Esc
        </NTooltip>
      </div>
    </header>

    <div class="relative min-h-0 min-w-0">
      <div
        ref="stage" class="buddy-image-viewer__stage absolute inset-0 overflow-hidden"
        :class="{ 'is-inspectable': clickToInspect, 'is-original-size': Math.abs(ratio - 1) < 0.001 }"
        @pointerdown="startStagePress" @pointermove="trackStagePress" @pointercancel="press = null"
        @click="clickStage" @dblclick="!clickToInspect && toggleSize()"
      />
      <div v-if="failed" class="absolute inset-0 flex items-center justify-center pointer-events-none" role="alert">
        {{ t('desktop.imagePreview.loadFailed') }}
      </div>
      <div v-else-if="!ready" class="absolute inset-0 grid place-items-center pointer-events-none">
        <NSpin size="small" :theme-overrides="{ color: 'var(--buddy-media-overlay-text)' }" />
      </div>
      <template v-if="sources.length > 1">
        <NButton
          v-if="index > 0"
          class="buddy-image-viewer__navigation absolute! left-4 top-1/2 -translate-y-1/2 buddy-icon-button"
          quaternary :theme-overrides="navigationTheme" :aria-label="t('desktop.imagePreview.previous')" @click="navigate(-1)"
        >
          <template #icon>
            <DesktopIcon :component="ChevronLeft24Regular" :size="20" />
          </template>
        </NButton>
        <NButton
          v-if="index < sources.length - 1"
          class="buddy-image-viewer__navigation absolute! right-4 top-1/2 -translate-y-1/2 buddy-icon-button"
          quaternary :theme-overrides="navigationTheme" :aria-label="t('desktop.imagePreview.next')" @click="navigate(1)"
        >
          <template #icon>
            <DesktopIcon :component="ChevronRight24Regular" :size="20" />
          </template>
        </NButton>
      </template>
    </div>

    <footer class="relative flex items-center justify-center pt-1 pb-[17px]">
      <div class="absolute bottom-full mb-1 text-xs" role="status" aria-live="polite">
        <span v-if="feedback" class="buddy-image-viewer__surface inline-block px-3 py-1 rounded-control">{{ t(feedback) }}</span>
      </div>
      <div class="buddy-image-viewer__surface flex h-[44px] items-center justify-center gap-[3px] px-[7px] rounded-[10px]">
        <NTooltip>
          <template #trigger>
            <NButton class="buddy-icon-button" quaternary :theme-overrides="buttonTheme" :disabled="!ready" :aria-label="t('desktop.imagePreview.zoomOut')" @click="zoomOut">
              <template #icon>
                <DesktopIcon :component="Subtract24Regular" />
              </template>
            </NButton>
          </template>
          {{ t('desktop.imagePreview.zoomOut') }}
        </NTooltip>
        <NTooltip>
          <template #trigger>
            <NButton quaternary :theme-overrides="buttonTheme" :disabled="!ready" :aria-label="t('desktop.imagePreview.originalSize')" @click="originalSize">
              <output class="w-10 text-center text-[13px] font-medium tabular-nums" :aria-label="t('desktop.imagePreview.zoomLevel')">{{ ready ? `${Math.round(ratio * 100)}%` : '—' }}</output>
            </NButton>
          </template>
          {{ t('desktop.imagePreview.originalSize') }} · 100%
        </NTooltip>
        <NTooltip>
          <template #trigger>
            <NButton class="buddy-icon-button" quaternary :theme-overrides="buttonTheme" :disabled="!ready" :aria-label="t('desktop.imagePreview.zoomIn')" @click="zoomIn">
              <template #icon>
                <DesktopIcon :component="Add24Regular" />
              </template>
            </NButton>
          </template>
          {{ t('desktop.imagePreview.zoomIn') }}
        </NTooltip>
        <span class="buddy-image-viewer__divider mx-[6px] h-4 w-px" aria-hidden="true" />
        <NTooltip v-for="control in transformControls" :key="control.key">
          <template #trigger>
            <NButton class="buddy-icon-button" quaternary :theme-overrides="buttonTheme" :disabled="!ready" :aria-label="t(control.key)" @click="control.action">
              <template #icon>
                <DesktopIcon :component="control.icon" />
              </template>
            </NButton>
          </template>
          {{ t(control.key) }}
        </NTooltip>
      </div>
    </footer>
  </div>
</template>

<style scoped lang="scss">
.buddy-image-viewer {
  color: var(--buddy-media-overlay-text);
  background: var(--buddy-media-overlay-background);
  -webkit-app-region: no-drag;
}

.buddy-image-viewer__header {
  -webkit-app-region: drag;
  padding-left: calc(20px + env(titlebar-area-x, 0px));
  background: var(--buddy-media-overlay-header);
  box-shadow: inset 0 -1px var(--buddy-media-overlay-border);
}

.buddy-image-viewer__actions {
  -webkit-app-region: no-drag;
}

.buddy-image-viewer__dimensions {
  color: var(--buddy-media-overlay-muted);
  border-left: 1px solid var(--buddy-media-overlay-divider);
}

.buddy-image-viewer__surface {
  background: var(--buddy-media-overlay-toolbar);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--buddy-media-overlay-muted) 22%, transparent), var(--buddy-media-overlay-shadow);
}

.buddy-image-viewer__stage {
  :deep(.viewer-container) {
    background: transparent;
  }

  :deep(.viewer-canvas) {
    cursor: grab;
  }

  :deep(.viewer-canvas img) {
    outline: 1px solid color-mix(in srgb, var(--buddy-media-overlay-shadow-color) 45%, transparent);
    box-shadow: 0 2px 5px -2px var(--buddy-media-overlay-shadow-color), 0 8px 26px -10px var(--buddy-media-overlay-shadow-color);
  }

  :deep(.viewer-canvas:active) {
    cursor: grabbing;
  }

  &.is-inspectable :deep(.viewer-canvas) {
    cursor: default;
  }

  &.is-inspectable :deep(.viewer-canvas img) {
    cursor: zoom-in;
  }

  &.is-inspectable.is-original-size :deep(.viewer-canvas img) {
    cursor: zoom-out;
  }
}

.buddy-image-viewer__navigation:focus-visible {
  outline: 2px solid var(--buddy-media-overlay-focus);
  outline-offset: 2px;
}

.buddy-image-viewer__divider {
  background: var(--buddy-media-overlay-divider);
}
</style>
