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
import { connectionArt } from '../model/connectionGraph'
import { isActionableConnectionNode } from '../model/connectionNodeMenu'
import ConnectionComputer from './ConnectionComputer.vue'

const props = defineProps<{
  item: ConnectionNode
  step: number
  vertical: boolean
  hot: boolean
  selected: boolean
  match: boolean
  dim: boolean
  dragging: boolean
}>()
const emit = defineEmits<{ select: [], reveal: [], contextmenu: [point: Point] }>()
const images = { mobile, tablet, ssh, wsl, runtime }
const actionable = computed(() => isActionableConnectionNode(props.item))
const art = computed(() => connectionArt(props.item))
const label = computed(() => `${props.item.name} · ${props.item.description}`)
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
  <NTooltip :delay="360" :disabled="!hint || dragging" class="pointer-events-none">
    <template #trigger>
      <button
        type="button" class="map-node relative block size-full p-0 border-0 rounded-micro bg-transparent text-fg cursor-grab touch-none ui-focus-ring"
        :class="[art, item.status, { selected, match, hot, dim, dragging, vertical }]"
        :style="{ '--step': `${step}px` }"
        :data-connection-kind="item.kind" :aria-label="label" :aria-pressed="selected"
        @click="!$event.detail && emit('select')"
        @focus="emit('reveal')"
        @contextmenu="openContextMenu"
        @keydown="handleKeydown"
      >
        <ConnectionComputer v-if="art === 'local'" class="art" />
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
          data-testid="device-route" aria-hidden="true"
        >
          <span v-for="name in item.routeLabels" :key="name">{{ name }}</span>
          <span v-if="nodeName" class="max-w-28 truncate text-muted font-400">{{ nodeName }}</span>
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
  font-size: clamp(12px, calc(var(--step) * 0.14), 14px);
  transition: opacity var(--buddy-motion-state-duration);

  &.local {
    font-size: clamp(13px, calc(var(--step) * 0.155), 15px);
  }

  &::before {
    content: '';
    position: absolute;
    inset: 77% -12% -4%;
    background: radial-gradient(ellipse, color-mix(in srgb, var(--buddy-text-strong) 14%, transparent), transparent 68%);
    pointer-events: none;
  }

  &.local::before {
    inset: 89% 3% -4%;
  }

  &.dim {
    opacity: 0.42;
  }

  &.dragging {
    cursor: grabbing;
  }
}

.art {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: contain;
  pointer-events: none;
  filter: drop-shadow(0 3px 3px color-mix(in srgb, var(--buddy-text-strong) 9%, transparent));
  transition: filter var(--buddy-motion-state-duration);
}

.idle:not(.runtime, .local) .art {
  filter: saturate(0.6) contrast(0.92);
}

.map-node:is(.hot, :focus-visible) .art {
  filter: drop-shadow(0 4px 6px color-mix(in srgb, var(--buddy-accent-text) 24%, transparent));
}

.route {
  left: calc(100% + clamp(8px, var(--step) * 0.2, 24px));
  top: 50%;
  translate: 0 -50%;
}

.vertical .route {
  left: 50%;
  top: -8px;
  translate: -50% -100%;
}

.caption {
  top: calc(100% + clamp(4px, var(--step) * 0.09, 12px));
  left: 50%;
  translate: -50% 0;
  width: max-content;
  max-width: min(var(--step) * 3, 250px);
  font-weight: 600;
  line-height: 1.4;
  background: color-mix(in srgb, var(--map-bg) 90%, transparent);
}

.local .caption {
  margin-top: 0.65em;
}

.hot .caption {
  color: var(--buddy-accent-text);
}

:is(.selected, .match) .caption {
  background: linear-gradient(var(--buddy-accent-surface), var(--buddy-accent-surface)), var(--map-bg);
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
</style>
