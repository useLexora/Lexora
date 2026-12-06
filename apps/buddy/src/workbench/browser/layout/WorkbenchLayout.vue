<script setup lang="ts">
import type { ComponentPublicInstance } from 'vue'
import type { WorkbenchSidebarLayoutChange } from '../../common/workbenchPanelLayout'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { computed, shallowRef, useTemplateRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { useWorkbenchAnchor } from '@/shared/ui/contributions/workbenchUiContext'
import { DESKTOP_WORKBENCH_WIDTH_LIMITS } from '../../common/workbenchPanelLayout'
import { useWorkbenchPanelResize } from './useWorkbenchPanelResize'

const props = withDefaults(defineProps<{
  language: BuddyLocale
  contextVisible?: boolean
  contextOnLeft?: boolean
  contextMaximized?: boolean
  sidebarCollapsible?: boolean
  sidebarResizable?: boolean
  sidebarCollapsed?: boolean
  sidebarWidth?: number | null
  workspaceMinimumWidth?: number
}>(), {
  contextVisible: true,
  contextOnLeft: false,
  contextMaximized: false,
  sidebarCollapsible: false,
  sidebarResizable: false,
  sidebarWidth: null,
  workspaceMinimumWidth: 288,
})
const emit = defineEmits<{ commitSidebarLayout: [change: WorkbenchSidebarLayoutChange] }>()
defineSlots<{
  context?: () => unknown
  workspace: () => unknown
  sidebar?: () => unknown
}>()
const { t } = useBuddyI18n(() => props.language)
const container = useTemplateRef<HTMLElement>('container')
const context = shallowRef<HTMLElement | null>(null)
function setContextElement(element: Element | ComponentPublicInstance | null) {
  context.value = element instanceof HTMLElement ? element : null
}
const sidebar = useTemplateRef<HTMLElement>('sidebar')
const maximized = computed(() => props.contextVisible && props.contextMaximized)
const regions = computed(() => props.contextOnLeft ? ['context', 'workspace'] as const : ['workspace', 'context'] as const)
useWorkbenchAnchor('workbench.sidebar', () => sidebar.value)
const {
  activePanel,
  beginResize,
  contextRange,
  contextStyle,
  contextWidth,
  handleResizeKeydown,
  sidebarRange,
  sidebarStyle,
  sidebarVisible,
  sidebarWidth,
} = useWorkbenchPanelResize({
  container,
  context,
  contextOnLeft: () => props.contextOnLeft,
  contextVisible: () => props.contextVisible && !maximized.value,
  workspaceMinimumWidth: () => maximized.value ? DESKTOP_WORKBENCH_WIDTH_LIMITS.context.minimum : props.workspaceMinimumWidth,
  onSidebarCommit: change => emit('commitSidebarLayout', change),
  sidebar,
  sidebarPreferredWidth: () => props.sidebarWidth,
  sidebarResizable: () => props.sidebarResizable,
  sidebarCollapsible: () => props.sidebarCollapsible,
  sidebarCollapsed: () => props.sidebarCollapsed,
})
const foldedSidebarNeighbor = computed(() => {
  if (!props.sidebarResizable || !sidebar.value || sidebarVisible.value)
    return null
  return context.value && props.contextVisible && (props.contextOnLeft || maximized.value) ? 'context' : 'workspace'
})
</script>

<template>
  <section
    ref="container"
    class="desktop-workbench-layout relative flex w-full h-full min-w-0 min-h-0 flex-1 bg-surface"
    :class="{
      'is-resizing': activePanel !== null,
      'is-context-on-left': contextOnLeft,
      'is-context-maximized': maximized,
    }"
    data-theme-surface="layout"
  >
    <div
      v-if="$slots.sidebar"
      ref="sidebar"
      class="desktop-workbench-layout__sidebar relative flex min-w-0 min-h-0 flex-none overflow-hidden"
      data-theme-surface="layout"
      :class="sidebarVisible ? 'w-workspace-sidebar opacity-100' : 'is-collapsed w-0 opacity-0 pointer-events-none invisible'"
      :style="sidebarStyle"
      :aria-hidden="!sidebarVisible"
      :inert="!sidebarVisible"
    >
      <slot name="sidebar" />
    </div>
    <div
      v-if="sidebarResizable && $slots.sidebar"
      class="desktop-workbench-layout__resizer desktop-workbench-layout__sidebar-resizer relative z-11 h-full flex-none outline-0 touch-none"
      :class="{ 'is-active': activePanel === 'sidebar', 'w-px': sidebarVisible, 'is-collapsed w-[4px] cursor-e-resize': !sidebarVisible, 'cursor-w-resize': sidebarVisible && sidebarWidth >= sidebarRange.maximum, 'cursor-ew-resize': sidebarVisible && sidebarWidth < sidebarRange.maximum }"
      data-testid="workbench-sidebar-resizer"
      role="separator"
      :aria-label="t('desktop.layout.resizeTaskSidebar')"
      aria-orientation="vertical"
      :aria-valuemax="Math.round(sidebarRange.maximum)"
      aria-controls="desktop-task-history"
      :aria-valuemin="sidebarCollapsible ? 0 : Math.round(sidebarRange.minimum)"
      :aria-valuetext="!sidebarVisible ? t('desktop.layout.taskSidebarCollapsed') : t('desktop.layout.panelWidthPixels', { width: Math.round(sidebarWidth) })"
      :aria-valuenow="Math.round(sidebarWidth)"
      tabindex="0"
      @keydown="handleResizeKeydown('sidebar', $event)"
      @pointerdown="beginResize('sidebar', $event)"
    >
      <span v-if="!sidebarVisible" class="desktop-workbench-layout__grip" aria-hidden="true" />
    </div>
    <template v-for="(region, index) in regions" :key="region">
      <main
        v-if="region === 'workspace'" v-show="!maximized" class="desktop-workbench-layout__workspace relative flex min-w-0 min-h-0 flex-1 flex-col overflow-hidden"
        data-theme-surface="layout"
        :class="{ 'has-sidebar-edge': foldedSidebarNeighbor === region }"
        :inert="maximized" :aria-hidden="maximized"
      >
        <slot name="workspace" />
      </main>
      <aside
        v-else-if="$slots.context" v-show="contextVisible" :ref="setContextElement" class="desktop-workbench-layout__context flex w-[var(--buddy-context-panel-width)] min-w-0 min-h-0"
        :class="[maximized ? 'flex-1 border-0' : ['flex-none', contextOnLeft ? 'border-r border-r-solid border-r-border border-l-0' : 'border-l border-l-solid border-l-border'], { 'has-sidebar-edge': foldedSidebarNeighbor === region }]"
        :style="contextStyle" :inert="!contextVisible" :aria-hidden="!contextVisible"
      >
        <slot name="context" />
      </aside>
      <div
        v-if="index === 0 && $slots.context && contextVisible && !maximized"
        class="desktop-workbench-layout__resizer relative z-11 w-[1px] h-full cursor-col-resize mr-px flex-[0_0_1px] outline-0 touch-none after:bg-transparent hover:after:bg-accent focus-visible:after:bg-accent"
        :class="{ 'is-active after:bg-accent': activePanel === 'context' }"
        data-testid="workbench-context-resizer"
        role="separator"
        :aria-label="t('desktop.layout.resizeContext')"
        aria-orientation="vertical"
        :aria-valuemax="Math.round(contextRange.maximum)"
        :aria-valuemin="Math.round(contextRange.minimum)"
        :aria-valuenow="Math.round(contextWidth)"
        tabindex="0"
        @keydown="handleResizeKeydown('context', $event)"
        @pointerdown="beginResize('context', $event)"
      />
    </template>
    <div v-if="activePanel" class="absolute z-10 inset-0 cursor-col-resize" aria-hidden="true" />
  </section>
</template>

<style scoped lang="scss">
.desktop-workbench-layout__sidebar {
  transition: opacity 100ms ease;
}

.desktop-workbench-layout__resizer:not(.is-collapsed)::before {
  position: absolute;
  top: 0;
  bottom: 0;
  left: -4px;
  width: 9px;
  content: '';
}

.desktop-workbench-layout__sidebar-resizer::before {
  width: 13px;
}

.has-sidebar-edge {
  border-inline-start: 1px solid var(--buddy-border-subtle);
}

.desktop-workbench-layout.is-resizing .desktop-workbench-layout__sidebar {
  transition: none;
}

.desktop-workbench-layout__resizer {
  &::after {
    position: absolute;
    top: 0;
    bottom: 0;
    left: 0;
    width: 2px;
    content: '';
    transform: translateX(-0.5px);
    transition: background-color var(--buddy-motion-state-duration) var(--buddy-motion-state-easing);
  }
}

.desktop-workbench-layout__sidebar-resizer {
  --sash-delay: 0s;

  &::after {
    left: -1px;
    pointer-events: none;
    background-color: var(--sash-highlight, transparent);
    transform: none;
  }

  &.is-collapsed::after {
    inset: 0;
    width: auto;
    border-radius: 2px;
    transition: background-color 100ms ease-out var(--sash-delay);
  }

  @media (hover: hover) {
    &:hover {
      --sash-highlight: var(--buddy-focus-ring);
      --sash-grip-opacity: 0;
      --sash-delay: 300ms;
    }
  }

  &:focus-visible,
  &.is-active {
    --sash-highlight: var(--buddy-focus-ring);
    --sash-grip-opacity: 0;
    --sash-delay: 0s;
  }
}

.desktop-workbench-layout__grip {
  position: absolute;
  left: 50%;
  top: 50%;
  width: 2px;
  height: 2px;
  pointer-events: none;
  color: color-mix(in srgb, var(--buddy-text-primary) 30%, transparent);
  background: currentColor;
  border-radius: 50%;
  box-shadow: 0 -5px currentColor, 0 5px currentColor;
  transform: translate(-50%, -50%);
  opacity: var(--sash-grip-opacity, 0.75);
  transition: opacity 100ms ease-out var(--sash-delay);
}

.desktop-workbench-layout.is-resizing {
  cursor: col-resize;
  user-select: none;
}

@media (forced-colors: active) {
  .desktop-workbench-layout__grip {
    forced-color-adjust: none;
    color: CanvasText;
    opacity: var(--sash-grip-opacity, 1);
  }
  .desktop-workbench-layout__sidebar-resizer::after { forced-color-adjust: none; background-color: transparent; }
  .desktop-workbench-layout__sidebar-resizer:is(:hover, :focus-visible, .is-active)::after { background-color: Highlight; }
}

@media (prefers-reduced-motion: reduce) {
  .desktop-workbench-layout__sidebar,
  .desktop-workbench-layout__sidebar-resizer::after,
  .desktop-workbench-layout__grip {
    transition-duration: 0s;
  }
}
</style>
