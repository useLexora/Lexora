import type { Ref } from 'vue'
import type { DesktopWorkbenchResizablePanel, WorkbenchSidebarLayoutChange } from '../../common/workbenchPanelLayout'
import { computed, onBeforeUnmount, onMounted, readonly, shallowRef, watch } from 'vue'
import {
  clampDesktopWorkbenchPanelWidth,
  DESKTOP_WORKBENCH_WIDTH_LIMITS,
  resolveDesktopWorkbenchPanelRange,
  resolveDesktopWorkbenchWidths,
  resolveSidebarDragWidth,
} from '../../common/workbenchPanelLayout'

interface UseDesktopWorkbenchResizeOptions {
  workspaceMinimumWidth: () => number
  container: Readonly<Ref<HTMLElement | null>>
  context: Readonly<Ref<HTMLElement | null>>
  contextOnLeft: () => boolean
  contextVisible: () => boolean
  sidebar: Readonly<Ref<HTMLElement | null>>
  sidebarResizable: () => boolean
  sidebarCollapsible: () => boolean
  sidebarCollapsed: () => boolean
  sidebarPreferredWidth: () => number | null
  onSidebarCommit: (change: WorkbenchSidebarLayoutChange) => void
}

const KEYBOARD_RESIZE_STEP = 16
const KEYBOARD_RESIZE_LARGE_STEP = 48

export function useWorkbenchPanelResize(options: UseDesktopWorkbenchResizeOptions) {
  const activePanel = shallowRef<DesktopWorkbenchResizablePanel | null>(null)
  const containerWidth = shallowRef(0)
  const preferredContextWidth = shallowRef<number | null>(null)
  const defaultSidebarWidth = shallowRef<number | null>(null)
  const previewWidth = shallowRef<number | null>(null)
  const sidebarVisible = computed(() => previewWidth.value !== null ? previewWidth.value > 0 : !(options.sidebarCollapsible() && options.sidebarCollapsed()))
  const preferredSidebarWidth = computed(() => previewWidth.value ?? options.sidebarPreferredWidth() ?? defaultSidebarWidth.value)
  const contextVisible = computed(() => options.context.value !== null && options.contextVisible())
  const widths = computed(() => resolveDesktopWorkbenchWidths({
    workspaceMinimumWidth: options.workspaceMinimumWidth(),
    containerWidth: containerWidth.value,
    contextVisible: contextVisible.value,
    preferredContextWidth: preferredContextWidth.value ?? DESKTOP_WORKBENCH_WIDTH_LIMITS.context.minimum,
    preferredSidebarWidth: preferredSidebarWidth.value ?? DESKTOP_WORKBENCH_WIDTH_LIMITS.sidebar.minimum,
    sidebarVisible: !!options.sidebar.value && sidebarVisible.value,
  }))
  const sidebarRange = computed(() => resolvePanelRange('sidebar'))
  const contextRange = computed(() => resolvePanelRange('context'))
  const sidebarStyle = computed(() => options.sidebarResizable() && preferredSidebarWidth.value !== null
    ? { width: `${widths.value.sidebarWidth}px` }
    : undefined)
  const contextStyle = computed(() => preferredContextWidth.value !== null && contextVisible.value
    ? { width: `${widths.value.contextWidth}px` }
    : undefined)
  let observer: ResizeObserver | null = null
  let drag: { pointerId: number, target: HTMLElement, startX: number, startWidth: number, otherPanelWidth: number } | null = null
  let pendingX: number | null = null
  let frame: number | null = null

  function measureLayout(): void {
    if (!options.container.value)
      return
    containerWidth.value = options.container.value.getBoundingClientRect().width
    if (preferredSidebarWidth.value === null && sidebarVisible.value && options.sidebar.value) {
      const width = options.sidebar.value.getBoundingClientRect().width
      if (width > 0)
        defaultSidebarWidth.value = width
    }
    if (preferredContextWidth.value === null && contextVisible.value) {
      preferredContextWidth.value = Math.max(
        DESKTOP_WORKBENCH_WIDTH_LIMITS.context.minimum,
        (containerWidth.value - widths.value.sidebarWidth) * 0.4,
      )
    }
  }

  function resolvePanelRange(panel: DesktopWorkbenchResizablePanel) {
    const fixedNeighbor = activePanel.value === panel ? drag?.otherPanelWidth : undefined
    return resolveDesktopWorkbenchPanelRange(panel, {
      workspaceMinimumWidth: options.workspaceMinimumWidth(),
      containerWidth: containerWidth.value,
      contextVisible: contextVisible.value,
      contextWidth: panel === 'sidebar' ? fixedNeighbor ?? widths.value.contextWidth : widths.value.contextWidth,
      sidebarWidth: panel === 'context' ? fixedNeighbor ?? widths.value.sidebarWidth : widths.value.sidebarWidth,
      sidebarVisible: !!options.sidebar.value && sidebarVisible.value,
    })
  }

  function resizeFromClientX(x: number): void {
    if (!drag)
      return
    const delta = x - drag.startX
    if (activePanel.value === 'sidebar') {
      const snap = options.sidebarCollapsible() ? { startedCollapsed: drag.startWidth === 0, collapsed: !sidebarVisible.value } : undefined
      const width = resolveSidebarDragWidth(drag.startWidth + delta, sidebarRange.value, snap)
      if (width === 0 && sidebarVisible.value && options.sidebar.value?.contains(drag.target.ownerDocument.activeElement))
        drag.target.focus({ preventScroll: true })
      previewWidth.value = width
    }
    else {
      preferredContextWidth.value = clampDesktopWorkbenchPanelWidth(drag.startWidth + (options.contextOnLeft() ? delta : -delta), contextRange.value)
    }
  }

  function flushResize(): void {
    frame = null
    if (pendingX !== null)
      resizeFromClientX(pendingX)
    pendingX = null
  }

  function beginResize(panel: DesktopWorkbenchResizablePanel, event: PointerEvent): void {
    if (drag || event.button !== 0 || !event.isPrimary || !(event.currentTarget instanceof HTMLElement))
      return
    measureLayout()
    const target = event.currentTarget
    const startWidth = panel === 'sidebar' ? widths.value.sidebarWidth : widths.value.contextWidth
    const otherPanelWidth = panel === 'sidebar' ? widths.value.contextWidth : widths.value.sidebarWidth
    drag = { pointerId: event.pointerId, target, startX: event.clientX, startWidth, otherPanelWidth }
    activePanel.value = panel
    target.setPointerCapture(event.pointerId)
    target.addEventListener('lostpointercapture', handlePointerEnd)
    window.addEventListener('blur', cancelResize)
    window.addEventListener('keydown', handleDragKey, true)
    window.addEventListener('pointercancel', handlePointerEnd)
    window.addEventListener('pointermove', handlePointerMove, { passive: false })
    window.addEventListener('pointerup', handlePointerEnd)
    event.preventDefault()
  }

  function handlePointerMove(event: PointerEvent): void {
    if (event.pointerId !== drag?.pointerId)
      return
    pendingX = event.clientX
    if (frame === null)
      frame = requestAnimationFrame(flushResize)
    event.preventDefault()
  }

  function handlePointerEnd(event: PointerEvent): void {
    if (event.pointerId !== drag?.pointerId)
      return
    if (event.type === 'pointerup') {
      resizeFromClientX(event.clientX)
      if (activePanel.value === 'sidebar' && previewWidth.value !== null && previewWidth.value !== drag.startWidth) {
        options.onSidebarCommit(previewWidth.value === 0 ? { collapsed: true } : { collapsed: false, width: previewWidth.value })
      }
    }
    cancelResize()
  }

  function handleDragKey(event: KeyboardEvent): void {
    if (event.key !== 'Escape' || activePanel.value !== 'sidebar')
      return
    event.preventDefault()
    event.stopPropagation()
    cancelResize()
  }

  function cancelResize(): void {
    if (!drag)
      return
    const { pointerId, target } = drag
    drag = null
    if (frame !== null)
      cancelAnimationFrame(frame)
    frame = null
    pendingX = null
    previewWidth.value = null
    activePanel.value = null
    target.removeEventListener('lostpointercapture', handlePointerEnd)
    if (target.hasPointerCapture(pointerId))
      target.releasePointerCapture(pointerId)
    window.removeEventListener('blur', cancelResize)
    window.removeEventListener('keydown', handleDragKey, true)
    window.removeEventListener('pointercancel', handlePointerEnd)
    window.removeEventListener('pointermove', handlePointerMove)
    window.removeEventListener('pointerup', handlePointerEnd)
  }

  function handleResizeKeydown(panel: DesktopWorkbenchResizablePanel, event: KeyboardEvent): void {
    if (drag)
      return
    if (panel === 'sidebar' && options.sidebarCollapsible() && (event.key === 'Enter' || (!sidebarVisible.value && event.key === 'ArrowRight'))) {
      if (!event.repeat)
        options.onSidebarCommit({ collapsed: sidebarVisible.value })
      event.preventDefault()
      return
    }
    const range = resolvePanelRange(panel)
    const currentWidth = panel === 'sidebar' ? widths.value.sidebarWidth : widths.value.contextWidth
    const step = (event.shiftKey ? KEYBOARD_RESIZE_LARGE_STEP : KEYBOARD_RESIZE_STEP) * (panel === 'context' && !options.contextOnLeft() ? -1 : 1)
    let width: number
    if (event.key === 'Home')
      width = range.minimum
    else if (event.key === 'End')
      width = range.maximum
    else if (event.key === 'ArrowLeft')
      width = currentWidth - step
    else if (event.key === 'ArrowRight')
      width = currentWidth + step
    else
      return
    event.preventDefault()
    if (width <= 0 && currentWidth === 0)
      return
    width = clampDesktopWorkbenchPanelWidth(width, range)
    if (width === currentWidth)
      return
    if (panel === 'sidebar')
      options.onSidebarCommit({ collapsed: false, width })
    else
      preferredContextWidth.value = width
  }

  onMounted(() => {
    measureLayout()
    observer = new ResizeObserver(measureLayout)
    if (options.container.value)
      observer.observe(options.container.value)
  })
  watch(() => !!options.sidebar.value && sidebarVisible.value && preferredSidebarWidth.value === null, (needsDefault) => {
    if (needsDefault)
      measureLayout()
  }, { flush: 'post' })
  watch(contextVisible, (visible) => {
    if (visible)
      measureLayout()
    else if (activePanel.value === 'context')
      cancelResize()
  }, { flush: 'post' })
  watch(options.sidebarResizable, (resizable) => {
    if (!resizable && activePanel.value === 'sidebar')
      cancelResize()
  })
  onBeforeUnmount(() => {
    observer?.disconnect()
    cancelResize()
  })

  return {
    activePanel: readonly(activePanel),
    contextRange,
    contextStyle,
    contextWidth: computed(() => widths.value.contextWidth),
    sidebarRange,
    sidebarStyle,
    sidebarVisible,
    sidebarWidth: computed(() => widths.value.sidebarWidth),
    beginResize,
    handleResizeKeydown,
  }
}
