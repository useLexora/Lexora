<script setup lang="ts">
import type { ConnectionNode, Point } from '../model/connectionGraph'
import { ArrowUp16Filled, Important16Filled } from '@vicons/fluent'
import { NTooltip } from 'naive-ui'
import { computed } from 'vue'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import mobile from '../assets/mobile.webp'
import runtime from '../assets/runtime.webp'
import ssh from '../assets/ssh.webp'
import tablet from '../assets/tablet.webp'
import wsl from '../assets/wsl.webp'
import { mobileRouteLayout } from '../model/connectionGraph'
import { isActionableConnectionNode } from '../model/connectionNodeMenu'
import ConnectionComputer from './ConnectionComputer.vue'

const props = defineProps<{
  item: ConnectionNode
  point: Point
  hub: Point
  selected: boolean
  match: boolean
  dim: boolean
  dragging: boolean
  iconHeight?: number
}>()
const emit = defineEmits<{ select: [], start: [event: PointerEvent], contextmenu: [point: Point] }>()
const images = { mobile, tablet, ssh, wsl, runtime }
const actionable = computed(() => isActionableConnectionNode(props.item))
const art = computed(() => 'tablet' in props.item && props.item.tablet ? 'tablet' : props.item.kind)
const label = computed(() => `${props.item.name} · ${props.item.description}`)
const route = computed(() => mobileRouteLayout(props.point, props.hub, art.value === 'tablet'))
const relayNode = computed(() => props.item.kind === 'mobile' ? props.item.relayNode : undefined)
const nodeName = computed(() => relayNode.value?.replace(/\.relay\.uselexora\.app$/, ''))
const hint = computed(() => props.item.kind === 'runtime' ? label.value : relayNode.value)

function openContextMenu(event: MouseEvent) {
  if (!actionable.value)
    return
  event.preventDefault()
  event.stopPropagation()
  emit('contextmenu', { x: event.clientX, y: event.clientY })
}

function handleKeydown(event: KeyboardEvent) {
  if (!actionable.value)
    return
  if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10'))
    return
  event.preventDefault()
  event.stopPropagation()
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
  emit('contextmenu', { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 })
}
</script>

<template>
  <NTooltip :delay="360" :disabled="!hint" class="pointer-events-none">
    <template #trigger>
      <button
        type="button" class="map-node absolute grid place-items-center p-0 border-0 bg-transparent text-fg cursor-pointer ui-focus-ring"
        :class="[art, item.status, { selected, match, dim, dragging, dense: iconHeight }]"
        :style="{ 'left': `${point.x}px`, 'top': `${point.y}px`, '--icon-height': iconHeight && `${iconHeight}px` }"
        :data-connection-kind="item.kind" :aria-label="label" :aria-pressed="selected"
        @pointerdown.stop="item.kind !== 'local' && item.kind !== 'runtime' && emit('start', $event)"
        @click="emit('select')"
        @contextmenu="openContextMenu"
        @keydown="handleKeydown"
      >
        <template v-if="art === 'local'">
          <span class="aura absolute aspect-square rounded-full pointer-events-none" />
          <ConnectionComputer class="art" />
        </template>
        <img v-else class="art" :src="images[art]" alt="" draggable="false">
        <template v-if="item.kind === 'runtime'">
          <span v-if="item.status === 'update'" class="runtime-notice absolute -right-1 bottom-0 grid size-4 place-items-center rounded-full bg-accent text-on-accent" aria-hidden="true">
            <DesktopIcon :component="ArrowUp16Filled" :size="14" />
          </span>
          <span v-else-if="item.status === 'error'" class="runtime-notice absolute -right-1 bottom-0 grid size-4 place-items-center rounded-full bg-warning text-warning-surface" aria-hidden="true">
            <DesktopIcon :component="Important16Filled" :size="14" />
          </span>
          <span v-else class="dot absolute bottom-1 right-0" :data-testid="item.status === 'missing' ? 'runtime-missing' : undefined" />
        </template>
        <span
          v-if="item.kind === 'mobile' && item.status === 'active'"
          class="route absolute grid justify-items-center whitespace-nowrap rounded-micro border border-solid border-border bg-raised px-2 py-0.5 text-xs font-600 text-accent-text"
          :style="route && { left: `calc(50% + ${route.x}px)`, top: `calc(50% + ${route.y}px)` }"
          data-testid="device-route" aria-hidden="true"
        >
          <span v-for="name in item.routeLabels" :key="name">{{ name }}</span>
          <span v-if="nodeName && route" class="absolute top-full mt-1 w-max truncate text-muted font-400" :style="{ maxWidth: `${route.nodeWidth}px` }">{{ nodeName }}</span>
        </span>
        <span class="caption absolute flex items-center justify-center gap-1.5 whitespace-nowrap px-2 py-0.5 rounded-micro">
          <span v-if="item.kind !== 'local' && item.kind !== 'runtime'" class="dot" />
          <span class="truncate">{{ item.name }}</span>
          <span v-if="item.kind === 'runtime' && item.status === 'update'" class="absolute top-full text-accent-text text-xs">{{ item.description }}</span>
        </span>
      </button>
    </template>
    <div class="max-w-70 break-all">
      {{ hint }}
    </div>
  </NTooltip>
</template>

<style scoped lang="scss">
.map-node {
  translate: -50% -50%;
  width: clamp(80px, min(19.2cqh, 12cqw), 168px);
  height: clamp(70px, min(16.6cqh, 11.4cqw), 145px);
  font-size: clamp(12px, 1.5cqw, 15px);
  border-radius: var(--buddy-radius-micro);
  transition: opacity var(--buddy-motion-state-duration);
  touch-action: none;

  &.local {
    width: clamp(91px, min(26.5cqh, 18cqw), 242px);
    height: auto;
    aspect-ratio: 485 / 356;
    font-size: clamp(13px, 1.65cqw, 17px);
  }

  &.runtime {
    width: clamp(34px, 5cqw, 54px);
    height: auto;
    aspect-ratio: 187 / 195;
    font-size: clamp(12px, 1.3cqw, 13px);
  }

  &.tablet {
    width: clamp(80px, min(19.2cqh, 12cqw), 168px);
    height: auto;
    aspect-ratio: 1.6;
  }

  &:is(.ssh, .wsl) {
    width: clamp(64px, min(17cqh, 11cqw), 151px);
    height: auto;
    aspect-ratio: 1.14;
  }

  &.dim {
    opacity: 0.42;
  }

  &.dragging {
    z-index: 2;
    cursor: grabbing;
  }
}

.art {
  position: absolute;
  width: 100%;
  height: 100%;
  object-fit: contain;
  pointer-events: none;
  filter: drop-shadow(0 3px 3px color-mix(in srgb, var(--buddy-text-strong) 9%, transparent));
  transition: transform var(--buddy-motion-state-duration), filter var(--buddy-motion-state-duration);
}

.mobile .art {
  height: 95%;
}

.idle:not(.runtime, .local) .art {
  filter: saturate(0.6) contrast(0.92);
}

.map-node:is(:hover, :focus-visible, .selected, .match) .art {
  transform: translateY(-3px) scale(1.035);
}

.aura {
  width: 160%;
  border: 1px solid var(--map-grid);
  background: radial-gradient(var(--map-wash), transparent);

  &::before {
    content: '';
    position: absolute;
    inset: 12%;
    border-radius: inherit;
    border: inherit;
    background: var(--map-halo);
  }
}

.route {
  left: 50%;
  top: 90%;
  translate: -50% -50%;
}

.caption {
  top: calc(100% + clamp(5px, 1.3cqh, 10px));
  left: 50%;
  transform: translateX(-50%);
  max-width: min(23cqw, 250px);
  font-weight: 600;
  line-height: 1.45;
}

.runtime .caption {
  font-weight: 500;
  max-width: min(21cqw, 200px);
}

.dense .caption {
  top: calc(100% + 3px);
}

:is(.selected, .match) .caption {
  background: var(--buddy-accent-surface);
  color: var(--buddy-accent-text);
}

.runtime-notice,
.dot {
  box-shadow: 0 0 0 2px var(--map-bg);
}

.dot {
  width: 8px;
  height: 8px;
  flex: none;
  background: var(--map-bg);
  border: 1px solid var(--buddy-text-secondary);
  border-radius: 50%;
}

.active .dot {
  background: var(--buddy-status-success-text);
  border-color: transparent;
}

.pending .dot {
  background: var(--buddy-status-warning-text);
  border-color: transparent;
}

.error .dot {
  background: var(--buddy-status-danger-text);
  border-color: transparent;
}

@container (max-width: 920px) {
  .route {
    padding-inline: 4px;
  }
}

@container (max-width: 640px) {
  .map-node:not(.local, .runtime) {
    width: min(16cqw, 83px);
    height: min(16cqw, 14cqh, 85px);
  }

  .caption {
    max-width: 29cqw;
    gap: 4px;
    padding-inline: 3px;
  }

  .runtime .caption {
    max-width: 25cqw;
  }
}

.map-node.dense {
  height: var(--icon-height);
  width: min(16cqw, calc(var(--icon-height) * 1.17));
  font-size: 13px;
}

@media (prefers-reduced-motion: reduce) {
  .map-node:is(:hover, :focus-visible, .selected, .match) .art {
    transform: none;
  }
}
</style>
