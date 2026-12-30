<script setup lang="ts">
import type { ConnectionNode, Point } from '../model/connectionGraph'
import { Add16Regular, ArrowReset20Regular, ScanDash20Regular, Subtract16Regular } from '@vicons/fluent'
import { NButton, NTooltip } from 'naive-ui'
import { computed, useId, useTemplateRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { useDesktopUi } from '@/shared/ui/desktopUiContext'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import { useConnections } from '../connectionsContext'
import ConnectionMapNode from './ConnectionMapNode.vue'
import { CONNECTION_MAX_ZOOM, CONNECTION_MIN_ZOOM, useConnectionCanvas } from './useConnectionCanvas'

const props = defineProps<{
  nodes: ConnectionNode[]
  inspector: HTMLElement | null
  selected?: string
  highlight?: string
}>()
const emit = defineEmits<{ select: [id?: string], contextmenu: [node: ConnectionNode, point: Point], dismissMenu: [] }>()
const { language } = useDesktopUi()
const { t } = useBuddyI18n(language)
const { mapState } = useConnections()
const patternId = useId()
const viewport = useTemplateRef<HTMLElement>('viewport')
const surface = useTemplateRef<HTMLElement>('surface')
const records = computed(() => new Map(props.nodes.map(item => [item.id, item])))
const { hosts, layout, mesh, zoom, dragging, focus, reveal, resetLayout, fit, setZoom } = useConnectionCanvas({
  viewport,
  surface,
  mapState,
  inspector: computed(() => props.inspector),
  nodes: computed(() => props.nodes),
  target: computed(() => props.highlight ?? props.selected),
  select,
  dismissMenu: () => emit('dismissMenu'),
})

function select(id?: string) {
  emit('dismissMenu')
  emit('select', id === props.selected ? undefined : id)
}
</script>

<template>
  <div ref="viewport" class="graph relative min-h-0 min-w-0 flex-1 overflow-clip select-none" data-testid="connection-map" @pointerdown.capture="emit('dismissMenu')">
    <svg v-if="layout" class="paper absolute inset-0 size-full pointer-events-none" aria-hidden="true">
      <defs>
        <pattern :id="patternId" patternUnits="userSpaceOnUse" :width="2 * layout.step" :height="2 * layout.rise" :patternTransform="mesh">
          <path :d="`M0 0 L${2 * layout.step} ${2 * layout.rise} M0 ${2 * layout.rise} L${2 * layout.step} 0`" fill="none" stroke="currentColor" :stroke-width="114 / zoom" />
        </pattern>
      </defs>
      <rect width="100%" height="100%" :fill="`url(#${patternId})`" />
    </svg>
    <div ref="surface" class="absolute inset-0 touch-none" />
    <Teleport v-for="[key, host] in hosts" :key="key" :to="host.container">
      <ConnectionMapNode
        v-if="layout && records.has(host.node.id)" :item="records.get(host.node.id)!" :step="layout.step" :vertical="layout.vertical"
        :selected="host.node.id === selected" :match="host.node.id === highlight" :hot="host.node.id === focus"
        :dragging="dragging === host.node.id" :dim="!!highlight && host.node.id !== highlight && host.node.id !== 'local' && host.node.id !== 'runtime'"
        @select="select(host.node.id)" @reveal="reveal(host.node.id)" @contextmenu="emit('contextmenu', records.get(host.node.id)!, $event)"
      />
    </Teleport>
    <div class="controls absolute bottom-4 right-4 flex items-center p-0.75 bg-raised border border-solid border-border rounded-menu text-muted" :class="{ 'beside-inspector': selected }">
      <NButton class="buddy-icon-button" size="small" quaternary :aria-label="t('desktop.canvas.zoomOut')" :disabled="zoom <= CONNECTION_MIN_ZOOM" @click="setZoom(zoom - 10)">
        <DesktopIcon :component="Subtract16Regular" />
      </NButton>
      <NButton size="small" quaternary :aria-label="t('desktop.canvas.resetZoom')" class="font-mono text-xs px-1" @click="setZoom(100)">
        {{ zoom }}%
      </NButton>
      <NButton class="buddy-icon-button" size="small" quaternary :aria-label="t('desktop.canvas.zoomIn')" :disabled="zoom >= CONNECTION_MAX_ZOOM" @click="setZoom(zoom + 10)">
        <DesktopIcon :component="Add16Regular" />
      </NButton>
      <span class="mx-1 w-px h-4 bg-border" />
      <NTooltip>
        <template #trigger>
          <NButton class="buddy-icon-button" size="small" quaternary :aria-label="t('desktop.canvas.fit')" @click="fit">
            <DesktopIcon :component="ScanDash20Regular" />
          </NButton>
        </template>
        {{ t('desktop.canvas.fit') }}
      </NTooltip>
      <NTooltip>
        <template #trigger>
          <NButton class="buddy-icon-button" size="small" quaternary :aria-label="t('connections.resetLayout')" @click="resetLayout">
            <DesktopIcon :component="ArrowReset20Regular" />
          </NButton>
        </template>
        {{ t('connections.resetLayout') }}
      </NTooltip>
    </div>
  </div>
</template>

<style scoped lang="scss">
.graph {
  --map-link: oklch(from var(--buddy-accent-text) clamp(0.6, l, 0.78) min(calc(c * 2.1), 0.19) h);
  container-type: size;
}

@container (width > 600px) {
  .controls.beside-inspector {
    right: calc(var(--inspector-width) + 32px);
  }
}

.paper {
  color: color-mix(in srgb, var(--map-link) 21%, transparent);
  mask-image: radial-gradient(ellipse 75% 80% at center, var(--buddy-text-strong) 60%, transparent 137%);
}

.graph :deep(.x6-edge path) {
  vector-effect: non-scaling-stroke;
}
</style>
