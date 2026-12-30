import type { Ref } from 'vue'
import type { ConnectionNode, Point } from '../model/connectionGraph'
import type { ConnectionLayout, DeviceSlot } from '../model/connectionLayout'
import { Graph } from '@antv/x6'
import { useElementSize, useEventListener } from '@vueuse/core'
import { computed, onBeforeUnmount, shallowRef, watch } from 'vue'
import { CANVAS_NODE_SHAPE, createCanvasNodeHost } from '@/shared/ui/canvas/canvasNodeHost'
import { connectionArt } from '../model/connectionGraph'
import { connectionLayout } from '../model/connectionLayout'
import { connectionRoutes, deviceOrigin, dropPoint } from '../model/isometricGeometry'
import { useConnectionPinch } from './useConnectionPinch'

export const CONNECTION_MIN_ZOOM = 50
export const CONNECTION_MAX_ZOOM = 200
const MIN_SCALE = CONNECTION_MIN_ZOOM / 100
const MAX_SCALE = CONNECTION_MAX_ZOOM / 100

interface CanvasOptions {
  viewport: Readonly<Ref<HTMLElement | null>>
  surface: Readonly<Ref<HTMLElement | null>>
  nodes: Readonly<Ref<ConnectionNode[]>>
  target: Readonly<Ref<string | undefined>>
  select: (id?: string) => void
  dismissMenu: () => void
}

function anchor(slot: DeviceSlot, point: Point = slot) {
  const args = { dx: point.x - slot.x, dy: slot.foot - slot.height / 2 + point.y - slot.y }
  return { cell: slot.id, anchor: { name: 'nodeCenter', args }, connectionPoint: 'anchor' }
}

export function useConnectionCanvas({ viewport, surface, nodes, target, select, dismissMenu }: CanvasOptions) {
  const { width, height } = useElementSize(viewport)
  const { hosts, view } = createCanvasNodeHost()
  const zoom = shallowRef(100)
  const mesh = shallowRef('')
  const layout = shallowRef<ConnectionLayout>()
  const dragging = shallowRef<string>()
  const hover = shallowRef<string>()
  const focus = computed(() => dragging.value ?? hover.value ?? target.value)
  const positions = new Map<string, Point>()
  let graph: Graph | undefined
  let progress = 0
  let cancelled = false
  const pinching = useConnectionPinch(surface, () => graph, MIN_SCALE)

  function devices() {
    const result = new Map<string, DeviceSlot>()
    for (const node of graph!.getNodes()) {
      const slot = layout.value!.slots.get(node.id)!
      const { x, y } = node.position()
      result.set(node.id, { ...slot, x: x + slot.width / 2, y: y + slot.foot })
    }
    return result
  }

  function route() {
    const value = graph!
    const scene = layout.value!
    const visible = devices()
    if (scene.overflow) {
      for (const [id, slot] of visible) {
        if (!slot.parent || id === 'runtime')
          continue
        const { y } = value.localToGraph(slot)
        if (y < -50 || y > scene.height + slot.height * value.zoom())
          visible.delete(id)
      }
    }
    const routes = connectionRoutes(visible, scene.step)
    for (const edge of value.getEdges()) {
      const path = routes.get(edge.getTargetCellId()!)
      edge.setVisible(!!path)
      if (path) {
        edge.setSource(anchor(visible.get(edge.getSourceCellId()!)!, path.outlet))
        edge.setVertices(path.vertices)
      }
    }
  }

  function paint() {
    if (!graph)
      return
    for (const node of nodes.value) {
      const edge = graph.getCellById(`edge:${node.id}`)
      if (!edge?.isEdge())
        continue
      const active = node.kind === 'runtime' || node.status === 'active'
      const hot = focus.value === node.id || focus.value === edge.getSourceCellId()
      edge.attr('line', {
        stroke: active && node.kind === 'wsl' ? 'var(--buddy-status-success-text)' : 'var(--map-link)',
        strokeWidth: hot ? 3.5 : 2.5,
        strokeDasharray: active ? 'none' : '7 7',
        opacity: active || hot ? 1 : 0.85,
      })
    }
  }

  function position(slot: DeviceSlot) {
    const manual = positions.get(slot.id)
    const scene = layout.value!
    const x = manual ? manual.x * scene.step : slot.x
    const y = (manual ? manual.y * scene.rise : slot.y) + slot.drift * progress
    return deviceOrigin(slot, { x, y })
  }

  function placeNodes() {
    for (const slot of layout.value!.slots.values()) {
      if (slot.id === dragging.value)
        continue
      const node = graph!.getCellById(slot.id)
      const { x, y } = position(slot)
      if (node?.isNode())
        node.position(x, y)
    }
    route()
  }

  function syncView() {
    const scene = layout.value!
    const value = graph!
    const { tx, ty } = value.translate()
    const scale = value.zoom()
    zoom.value = Math.round(scale * 100)
    mesh.value = `translate(${tx} ${ty}) scale(${scale})`
    if (scene.overflow) {
      const offset = (scene.height / 2 - 32 - ty) / scale - scene.center.y
      progress = Math.min(1, Math.max(0, offset / scene.overflow))
      placeNodes()
    }
    dismissMenu()
  }

  function reveal(id?: string) {
    const scene = layout.value
    const slot = id && scene?.slots.get(id)
    if (!graph || !slot || !scene)
      return
    const span = scene.overflow - slot.drift
    if (span && !positions.has(slot.id)) {
      const ratio = Math.min(1, Math.max(0, (slot.y - scene.center.y) / span))
      graph.translate(graph.translate().tx, scene.height / 2 - 32 - (scene.center.y + ratio * scene.overflow) * graph.zoom())
    }
    const p = graph.localToGraph(position(slot))
    const w = slot.width * graph.zoom()
    const h = slot.height * graph.zoom()
    const dx = Math.max(16 - p.x, Math.min(0, scene.width - 16 - p.x - w))
    const dy = Math.max(16 - p.y, Math.min(0, scene.height - 96 - p.y - h))
    if (dx || dy)
      graph.translateBy(dx, dy)
  }

  function finishDrag(free: boolean) {
    const scene = layout.value
    const id = dragging.value
    dragging.value = undefined
    if (!scene || !id)
      return
    const current = devices()
    const device = current.get(id)
    if (device && !cancelled && !pinching.value) {
      const point = dropPoint(device, [...current.values()], scene.step, graph!.zoom(), free)
      if (point)
        positions.set(id, { x: point.x / scene.step, y: (point.y - device.drift * progress) / scene.rise })
    }
    placeNodes()
  }

  function createGraph(container: HTMLElement) {
    const value = new Graph({
      container,
      async: false,
      grid: { visible: false, size: 1 },
      createCellView: cell => cell.isNode() ? view : undefined,
      background: { color: 'transparent' },
      panning: { enabled: true, eventTypes: ['leftMouseDown', 'mouseWheelDown'] },
      scaling: { min: 0.01, max: MAX_SCALE },
      mousewheel: { enabled: true, factor: 1.12, zoomAtMousePosition: true, minScale: MIN_SCALE, maxScale: MAX_SCALE, guard: event => event.deltaY < 0 || zoom.value > CONNECTION_MIN_ZOOM },
      clickThreshold: 1,
      moveThreshold: 1,
      preventDefaultMouseDown: true,
      interacting: {
        nodeMovable: true,
        edgeMovable: false,
        edgeLabelMovable: false,
        arrowheadMovable: false,
        vertexAddable: false,
        vertexMovable: false,
        vertexDeletable: false,
        magnetConnectable: false,
      },
      connecting: { allowBlank: false, allowLoop: false, allowNode: false, allowEdge: false, allowPort: false },
    })
    value.on('scale', syncView)
    value.on('translate', syncView)
    value.on('node:move', ({ node }) => {
      cancelled = false
      dragging.value = node.id
    })
    value.on('node:moving', ({ node }) => {
      if (cancelled) {
        const { x, y } = position(layout.value!.slots.get(node.id)!)
        node.position(x, y)
      }
      route()
    })
    value.on('node:moved', ({ e }) => finishDrag(e.altKey))
    value.on('cell:mouseenter', ({ cell }) => hover.value = cell.isEdge() ? cell.getTargetCellId() ?? undefined : cell.id)
    value.on('cell:mouseleave', () => hover.value = undefined)
    value.on('cell:click', ({ cell, e }) => {
      if (!pinching.value && !e.button)
        select(cell.isEdge() ? cell.getTargetCellId() ?? undefined : cell.id)
    })
    value.on('blank:click', () => {
      if (!pinching.value)
        select()
    })
    value.on('blank:dblclick', fit)
    return value
  }

  function sync() {
    if (!surface.value || !width.value || !height.value)
      return
    const scene = connectionLayout(nodes.value, width.value, height.value)
    const value = graph ??= createGraph(surface.value)
    const prev = layout.value
    const center = { x: scene.center.x, y: scene.center.y + scene.overflow * progress }
    if (prev && prev.vertical === scene.vertical) {
      const current = value.graphToLocal(prev.width / 2, prev.height / 2 - 32)
      center.x += (current.x - prev.center.x) * scene.step / prev.step
      center.y += (current.y - prev.center.y - prev.overflow * progress) * scene.step / prev.step
    }
    layout.value = scene
    value.resize(scene.width, scene.height)
    value.batchUpdate('connections', () => {
      for (const node of value.getNodes()) {
        if (!scene.slots.has(node.id)) {
          positions.delete(node.id)
          value.removeCell(node)
        }
      }
      for (const slot of scene.slots.values()) {
        const cell = value.getCellById(slot.id)
        if (cell?.isNode())
          cell.resize(slot.width, slot.height)
        else
          value.addNode({ id: slot.id, shape: CANVAS_NODE_SHAPE, width: slot.width, height: slot.height, zIndex: 1 })
      }
      for (const slot of scene.slots.values()) {
        const parent = slot.parent && scene.slots.get(slot.parent)
        if (!parent)
          continue
        const id = `edge:${slot.id}`
        const edge = value.getCellById(id) ?? value.addEdge({ id, zIndex: 0, source: parent.id, target: slot.id, attrs: { line: { targetMarker: null }, wrap: { strokeWidth: 16 } } })
        if (edge.isEdge())
          edge.setTarget(anchor(slot))
      }
      placeNodes()
      paint()
    })
    value.positionPoint(center, scene.width / 2, scene.height / 2 - 32)
    syncView()
    reveal(target.value)
  }

  function resetLayout() {
    const scene = layout.value
    if (!graph || !scene)
      return
    positions.clear()
    graph.zoomTo(1)
    progress = 0
    graph.positionPoint(scene.center, scene.width / 2, scene.height / 2 - 32)
    placeNodes()
  }

  function fit() {
    graph?.zoomToFit({ useCellGeometry: true, padding: { left: 64, right: 64, top: 28, bottom: 104 }, maxScale: 1 })
    graph?.translateBy(0, -32)
  }

  useEventListener(viewport, 'wheel', (event) => {
    const scene = layout.value
    if (!graph || !scene?.overflow || zoom.value < CONNECTION_MIN_ZOOM || event.ctrlKey || event.metaKey)
      return
    event.preventDefault()
    event.stopPropagation()
    const top = scene.height / 2 - 32 - scene.center.y * graph.zoom()
    const next = Math.max(top - scene.overflow * graph.zoom(), Math.min(top, graph.translate().ty - event.deltaY))
    graph.translate(graph.translate().tx - event.deltaX, next)
  }, { capture: true, passive: false })
  useEventListener('keydown', (event) => {
    const slot = dragging.value && layout.value?.slots.get(dragging.value)
    if (event.key === 'Escape' && slot) {
      event.preventDefault()
      cancelled = true
      const { x, y } = position(slot)
      const node = graph?.getCellById(slot.id)
      if (node?.isNode())
        node.position(x, y)
      route()
    }
  }, { capture: true })
  useEventListener('blur', () => {
    if (dragging.value) {
      cancelled = true
      finishDrag(false)
    }
  })

  const topology = computed(() => nodes.value.map(node => `${node.id}:${connectionArt(node)}`))
  watch([width, height, topology], ([w, h, next], [oldW, oldH, prev]) => {
    if (w !== oldW || h !== oldH || next.length !== prev.length || next.some((id, i) => id !== prev[i]))
      sync()
  }, { flush: 'post' })
  watch([nodes, focus], paint)
  watch(target, reveal, { flush: 'post' })
  onBeforeUnmount(() => graph?.dispose())

  return { hosts, layout, mesh, zoom, dragging, focus, reveal, resetLayout, fit, setZoom: (percent: number) => graph?.zoomTo(Math.min(MAX_SCALE, Math.max(MIN_SCALE, percent / 100))) }
}
