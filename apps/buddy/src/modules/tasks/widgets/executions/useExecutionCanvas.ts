import type { Ref } from 'vue'
import type { ExecutionCanvasNode } from '../../model/executions/executionCanvas'
import { Graph } from '@antv/x6'
import { useEventListener, useIntersectionObserver, useResizeObserver } from '@vueuse/core'
import { computed, onBeforeUnmount, shallowRef, watch } from 'vue'
import { CANVAS_NODE_SHAPE, createCanvasNodeHost } from '@/shared/ui/canvas/canvasNodeHost'
import { conversationCanvasConnection } from '../../model/canvas/conversationCanvasConnections'
import { executionNeedsAttention } from '../../model/executions/executionCanvas'
import { useChatTranscriptValue } from '../transcript/chatTranscriptPresentation'

export function useExecutionCanvas(container: Readonly<Ref<HTMLElement | null>>, surface: Readonly<Ref<HTMLElement | null>>, nodes: Readonly<Ref<readonly ExecutionCanvasNode[]>>) {
  const host = createCanvasNodeHost()
  const graph = shallowRef<Graph | null>(null)
  const nearby = shallowRef(false)
  const zoom = shallowRef(100)
  const savedPositions = useChatTranscriptValue('execution-canvas:positions', new Map<string, { x: number, y: number }>())
  const manualPositions = new Map(savedPositions.value)
  let applying = false
  let pendingFocus: string | null = null
  const geometry = computed(() => JSON.stringify(nodes.value.map(node => [node.execution.runId, node.parentId, node.x, node.y, node.width, node.height])))
  const viewport = useChatTranscriptValue<{ tx: number, ty: number, scale: number, fittedSize: string | null } | null>('execution-canvas:viewport', null)
  let frame = 0
  let fittedSize: string | null = null
  let syncedGeometry: string | null = null
  let fitTimer: ReturnType<typeof setTimeout> | undefined

  function cancelFit() {
    clearTimeout(fitTimer)
    fitTimer = undefined
  }

  function scheduleFit() {
    cancelFit()
    fitTimer = setTimeout(() => {
      fitTimer = undefined
      const element = surface.value
      if (element && fittedSize !== `${element.clientWidth}:${element.clientHeight}`)
        place(true)
    }, 150)
  }

  function preserveViewport() {
    cancelFit()
    const element = surface.value
    if (element?.clientWidth && element.clientHeight)
      fittedSize = `${element.clientWidth}:${element.clientHeight}`
  }

  function focus(id: string) {
    preserveViewport()
    const value = graph.value
    const node = value?.getCellById(id)
    const element = surface.value
    if (!value || !node || !element?.clientWidth || !element.clientHeight) {
      pendingFocus = id
      return
    }
    const bounds = node.getBBox()
    value.positionPoint(bounds.center, element.clientWidth / 2, element.clientHeight / 2)
    pendingFocus = null
  }

  function place(readable: boolean) {
    cancelFit()
    const value = graph.value
    const element = surface.value
    if (!value || !element || !nodes.value.length)
      return
    const bounds = value.getContentArea({ useCellGeometry: true })
    const scale = Math.max(readable ? 0.75 : 0.35, Math.min(1, (element.clientWidth - 32) / bounds.width, (element.clientHeight - 32) / bounds.height))
    value.zoomTo(scale)
    const focus = nodes.value.find(node => executionNeedsAttention(node.execution)) ?? nodes.value[1] ?? nodes.value[0]!
    const focusBounds = value.getCellById(focus.execution.runId)!.getBBox()
    const center = {
      x: readable && bounds.width * scale > element.clientWidth - 32 ? focusBounds.center.x : bounds.x + bounds.width / 2,
      y: readable && bounds.height * scale > element.clientHeight - 32 ? focusBounds.center.y : bounds.y + bounds.height / 2,
    }
    value.positionPoint(center, element.clientWidth / 2, element.clientHeight / 2)
    fittedSize = `${element.clientWidth}:${element.clientHeight}`
  }

  function updateEdge(id: string) {
    const edge = graph.value?.getCellById(id)
    if (!edge?.isEdge())
      return
    const source = edge.getSourceNode()
    const target = edge.getTargetNode()
    if (!source || !target)
      return
    const connection = conversationCanvasConnection(source.getBBox(), target.getBBox(), 'horizontal')
    edge.setSource({ cell: source.id, anchor: 'right', connectionPoint: 'anchor' })
    edge.setTarget({ cell: target.id, anchor: 'left', connectionPoint: 'anchor' })
    edge.setVertices(connection.vertices)
  }

  function sync() {
    const value = graph.value
    if (!value)
      return
    applying = true
    const desired = new Set<string>()
    value.batchUpdate('executions', () => {
      for (const node of nodes.value) {
        const id = node.execution.runId
        desired.add(id)
        const position = manualPositions.get(id) ?? node
        const cell = value.getCellById(id) ?? value.addNode({ id, shape: CANVAS_NODE_SHAPE, x: position.x, y: position.y, width: node.width, height: node.height, zIndex: 1 })
        if (cell.isNode() && (cell.position().x !== position.x || cell.position().y !== position.y))
          cell.position(position.x, position.y)
      }
      for (const node of nodes.value) {
        if (!node.parentId)
          continue
        const id = `edge:${node.parentId}:${node.execution.runId}`
        desired.add(id)
        if (!value.getCellById(id)) {
          value.addEdge({
            id,
            source: { cell: node.parentId, anchor: 'right' },
            target: { cell: node.execution.runId, anchor: 'left' },
            connector: { name: 'rounded', args: { radius: 12 } },
            attrs: { line: { stroke: 'var(--buddy-border-strong)', strokeWidth: 1.5, targetMarker: { name: 'block', width: 5, height: 4 } } },
            zIndex: 0,
          })
        }
        updateEdge(id)
      }
      for (const cell of value.getCells()) {
        if (!desired.has(cell.id))
          value.removeCell(cell)
      }
    })
    for (const id of manualPositions.keys()) {
      if (!desired.has(id))
        manualPositions.delete(id)
    }
    applying = false
    syncedGeometry = geometry.value
  }

  function release() {
    cancelAnimationFrame(frame)
    frame = 0
    cancelFit()
    syncedGeometry = null
    if (graph.value) {
      viewport.value = { ...graph.value.translate(), scale: graph.value.zoom(), fittedSize }
      savedPositions.value = new Map(manualPositions)
      graph.value.dispose()
      graph.value = null
      host.hosts.clear()
    }
    fittedSize = null
  }

  function updateVisibility() {
    frame = 0
    const element = surface.value
    if (!nearby.value || !container.value || !element?.clientWidth || !element.clientHeight) {
      release()
      return
    }
    if (graph.value) {
      if (syncedGeometry !== geometry.value)
        sync()
      if (graph.value.options.width !== element.clientWidth || graph.value.options.height !== element.clientHeight) {
        graph.value.resize(element.clientWidth, element.clientHeight)
        scheduleFit()
      }
      if (pendingFocus)
        focus(pendingFocus)
      return
    }
    const value = new Graph({
      container: container.value!,
      width: element.clientWidth,
      height: element.clientHeight,
      virtual: { enabled: true, margin: 160 },
      createCellView: cell => cell.isNode() ? host.view : undefined,
      background: { color: 'transparent' },
      panning: { enabled: true, eventTypes: ['leftMouseDown', 'mouseWheelDown'] },
      mousewheel: { enabled: true, modifiers: ['ctrl', 'meta'], minScale: 0.35, maxScale: 1.5, zoomAtMousePosition: true },
      scaling: { min: 0.35, max: 1.5 },
      preventDefaultMouseDown: false,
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
    graph.value = value
    value.on('scale', () => zoom.value = Math.round(value.zoom() * 100))
    value.on('node:change:position', ({ node }) => {
      if (applying)
        return
      manualPositions.set(node.id, node.position())
      for (const edge of value.getConnectedEdges(node))
        updateEdge(edge.id)
    })
    sync()
    if (viewport.value) {
      value.zoomTo(viewport.value.scale)
      value.translate(viewport.value.tx, viewport.value.ty)
      fittedSize = viewport.value.fittedSize
      if (fittedSize !== `${element.clientWidth}:${element.clientHeight}`)
        scheduleFit()
    }
    else {
      place(true)
    }
    if (pendingFocus)
      focus(pendingFocus)
  }

  function schedule() {
    if (!frame)
      frame = requestAnimationFrame(updateVisibility)
  }

  useIntersectionObserver(surface, ([entry]) => nearby.value = entry?.isIntersecting ?? false, { rootMargin: '240px' })
  useResizeObserver(surface, schedule)
  useEventListener(container, ['pointerdown', 'wheel'], preserveViewport, { passive: true })
  watch([nearby, geometry], schedule, { flush: 'post' })
  onBeforeUnmount(release)

  return {
    hosts: host.hosts,
    zoom,
    active: computed(() => graph.value !== null),
    fit: () => place(false),
    arrange: () => {
      manualPositions.clear()
      syncedGeometry = null
      cancelAnimationFrame(frame)
      updateVisibility()
      place(false)
    },
    zoomBy: (amount: number) => {
      preserveViewport()
      graph.value?.zoom(amount)
    },
    focus,
  }
}
