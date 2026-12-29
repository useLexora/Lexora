<script setup lang="ts">
import type { ConnectionNode, Point } from '../model/connectionGraph'
import { Add16Regular, ScanDash20Regular, Subtract16Regular } from '@vicons/fluent'
import { NButton, NTooltip } from 'naive-ui'
import { computed, useTemplateRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { useDesktopUi } from '@/shared/ui/desktopUiContext'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import { branchLayout, connectionBranches, connectionWire } from '../model/connectionGraph'
import { useGraphViewport } from '../state/useGraphViewport'
import ConnectionMapNode from './ConnectionMapNode.vue'

const props = defineProps<{
  nodes: ConnectionNode[]
  selected?: string
  highlight?: string
}>()
const emit = defineEmits<{ select: [id?: string], contextmenu: [node: ConnectionNode, point: Point], dismissMenu: [] }>()
const { language } = useDesktopUi()
const { t } = useBuddyI18n(language)
const viewport = useTemplateRef<HTMLElement>('viewport')
const branches = computed(() => connectionBranches(props.nodes))
const rows = computed(() => branches.value.rows)
const { compact, zoom, bounds, stage, pannable, positions, dragging, laneHeight, pixels, reveal, resetLayout, setZoom, start, move, stop } = useGraphViewport(viewport, rows)
const scene = computed(() => {
  const nodes: { item: ConnectionNode, point: Point, position: Point, lane: number, iconHeight?: number }[] = []
  const anchors = { local: { x: compact.value ? 0.39 : 0.431, y: 0.466 }, runtime: { x: 0.646, y: 0.466 } }
  const lane = laneHeight()
  const hub = pixels(anchors.local, lane)
  const engine = pixels(anchors.runtime, lane)
  const lines = [{ id: 'runtime', kind: 'runtime', active: true, d: connectionWire(hub, engine, false) }]
  for (const item of props.nodes) {
    if (item.kind === 'local' || item.kind === 'runtime')
      nodes.push({ item, point: anchors[item.kind], position: item.kind === 'local' ? hub : engine, lane })
  }
  for (const [side, right] of [[branches.value.left, false], [branches.value.right, true]] as const) {
    const height = laneHeight(side.length)
    const branch = branchLayout(side.length, right, compact.value, height)
    side.forEach((item, index) => {
      const point = (!compact.value && positions.get(item.id)) || branch.point(index)
      const position = pixels(point, height)
      nodes.push({ item, point, position, lane: height, iconHeight: branch.iconHeight })
      lines.push({ id: item.id, kind: item.kind, active: item.status === 'active', d: connectionWire(right ? engine : hub, position, !right) })
    })
  }
  return { nodes, lines, hub }
})

watch([() => props.highlight || props.selected, rows, () => laneHeight()], ([id]) => {
  if (id) {
    const target = scene.value.nodes.find(node => node.item.id === id)
    if (target)
      reveal(target.point, target.lane)
  }
}, { flush: 'post' })
</script>

<template>
  <div class="graph relative min-h-0 min-w-0 flex-1 overflow-hidden select-none" data-testid="connection-map">
    <div ref="viewport" class="viewport absolute inset-0 overflow-auto overscroll-contain" @scroll.passive="emit('dismissMenu')" @pointermove="move" @pointerup="stop" @pointercancel="stop" @lostpointercapture="stop">
      <div class="relative min-h-full min-w-full overflow-clip" :style="bounds" @click.self="emit('dismissMenu'); emit('select')">
        <div
          class="absolute left-1/2 top-1/2 touch-none" :class="{ 'cursor-grab': pannable, 'cursor-grabbing': dragging === 'canvas' }"
          :style="stage" @pointerdown.self="emit('dismissMenu'); start($event)" @click.self="emit('dismissMenu'); emit('select')"
        >
          <svg class="absolute inset-0 size-full pointer-events-none" aria-hidden="true" fill="none" stroke-linecap="round">
            <path v-for="line in scene.lines" :key="line.id" :d="line.d" class="wire" :class="{ offline: !line.active, local: line.kind === 'wsl', hot: line.id === selected || line.id === highlight }" />
          </svg>
          <ConnectionMapNode
            v-for="{ item, point, position, iconHeight, lane } in scene.nodes" :key="item.id" :item="item" :icon-height="iconHeight"
            :point="position" :hub="scene.hub" :selected="item.id === selected"
            :dragging="dragging === item.id" :match="item.id === highlight" :dim="!!highlight && item.id !== highlight && item.kind !== 'local' && item.kind !== 'runtime'"
            @select="emit('dismissMenu'); emit('select', item.id === selected ? undefined : item.id)"
            @start="emit('dismissMenu'); start($event, item.id, point, lane)"
            @contextmenu="emit('contextmenu', item, $event)"
          />
        </div>
      </div>
    </div>
    <div class="controls absolute bottom-4 right-4">
      <NButton class="buddy-icon-button" size="small" quaternary :aria-label="t('desktop.canvas.zoomOut')" :disabled="zoom <= 60" @click="setZoom(zoom - 10)">
        <DesktopIcon :component="Subtract16Regular" />
      </NButton>
      <NButton size="small" quaternary :aria-label="t('desktop.canvas.resetZoom')" class="font-mono text-xs px-1" @click="setZoom(100)">
        {{ zoom }}%
      </NButton>
      <NButton class="buddy-icon-button" size="small" quaternary :aria-label="t('desktop.canvas.zoomIn')" :disabled="zoom >= 160" @click="setZoom(zoom + 10)">
        <DesktopIcon :component="Add16Regular" />
      </NButton>
      <span class="mx-1 w-px h-4 bg-border" />
      <NTooltip>
        <template #trigger>
          <NButton class="buddy-icon-button" size="small" quaternary :aria-label="t('connections.resetLayout')" @click="resetLayout">
            <DesktopIcon :component="ScanDash20Regular" />
          </NButton>
        </template>
        {{ t('connections.resetLayout') }}
      </NTooltip>
    </div>
  </div>
</template>

<style scoped lang="scss">
.graph {
  container-type: size;
}

.viewport {
  scrollbar-width: thin;
  scrollbar-color: var(--buddy-border-strong) transparent;
}

.wire {
  stroke-width: 1.8px;
  stroke: color-mix(in srgb, var(--buddy-accent-text) 66%, var(--map-bg));

  &.local {
    stroke: color-mix(in srgb, var(--buddy-status-success-text) 76%, var(--map-bg));
  }

  &.offline {
    stroke: color-mix(in srgb, var(--buddy-text-secondary) 48%, var(--map-bg));
    stroke-dasharray: 4 7;
  }

  &.hot {
    stroke-width: 2.5px;
    stroke: var(--buddy-accent-text);
  }
}

.controls {
  display: flex;
  align-items: center;
  padding: 3px;
  background: var(--buddy-surface-raised);
  border: 1px solid var(--buddy-border-subtle);
  border-radius: var(--buddy-menu-radius);
  color: var(--buddy-text-secondary);
}
</style>
