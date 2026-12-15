<script setup lang="ts">
import type {
  DesktopBrowserApi,
  DesktopBrowserGuestDescriptor,
} from '@buddy-electron/shared/desktopApi'
import type { BrowserGuestCatalog } from './BrowserGuestCatalog'
import type { BrowserGuestSurface } from './browserGuestSurface'
import type { SurfaceLayout, SurfaceLayoutGeometry, SurfaceLayoutLease, SurfaceLayoutOptions } from '@/shared/ui/surfaces/surfaceLayout'
import { onBeforeUnmount, onMounted, useTemplateRef, watch } from 'vue'
import { attachContentOverlay } from '@/platform/desktop/contentOverlay'
import { hiddenSurfaceGeometry } from '@/shared/ui/surfaces/surfaceLayout'

import { browserSurfaceOccluded } from './browserSurfaceOcclusion'
import { useBrowserPresentationLocations } from './useBrowserPresentationLocations'

const props = defineProps<{
  api: DesktopBrowserApi
  catalog: BrowserGuestCatalog
  layout: SurfaceLayout
}>()

const hostElement = useTemplateRef<HTMLElement>('hostElement')
const guests = new Map<string, BrowserGuestEntry>()
const surfaces = new Map<string, BrowserGuestSurface>()
let mounted = false
let presentationId: string | null = null
const observations = new Map<Document, () => void>()
let revision = 0
let stopGuestsChanged: (() => void) | null = null
const presentations = useBrowserPresentationLocations(props.api, () => {
  for (const entry of guests.values()) {
    entry.previous = null
    clearPreview(entry)
  }
  scheduleLayout()
})

interface BrowserGuestEntry {
  descriptor: DesktopBrowserGuestDescriptor
  element: HTMLElement
  layout: SurfaceLayoutLease | null
  nativeName?: string
  measuredSurface?: BrowserGuestSurface
  geometry: SurfaceLayoutGeometry
  pageId: string | null
  preview?: HTMLImageElement
  previous: { geometry: string, surface?: BrowserGuestSurface } | null
}

onMounted(async () => {
  mounted = true
  presentationId = await props.api.acquirePresentation()
  if (!mounted)
    return
  stopGuestsChanged = watch(props.catalog.snapshot, reconcileGuests, { immediate: true })
  void props.catalog.refresh().catch(() => {})
})

onBeforeUnmount(() => {
  mounted = false
  for (const stop of observations.values()) stop()
  observations.clear()
  stopGuestsChanged?.()
  stopGuestsChanged = null
  for (const entry of guests.values())
    removeGuest(entry)
  guests.clear()
})

function contextWindowName(element: HTMLElement): string | undefined {
  return element.closest<HTMLElement>('[data-browser-context-window]')?.dataset.browserContextWindow
}

function show(sessionId: string, surface: BrowserGuestSurface): void {
  if (surface.element.ownerDocument !== document && !contextWindowName(surface.element)) {
    const previous = surfaces.get(sessionId)
    if (previous)
      hide(sessionId, previous)
    return
  }
  surfaces.set(sessionId, surface)
  scheduleLayout()
}

function hide(sessionId: string, surface: BrowserGuestSurface): void {
  if (surfaces.get(sessionId) !== surface)
    return
  surfaces.delete(sessionId)
  const entry = guests.get(sessionId)
  if (entry) {
    entry.geometry = hiddenSurfaceGeometry
    clearPreview(entry)
    void present(entry)
  }
  scheduleLayout()
}

defineExpose({ presentations, hide, show, layout: scheduleLayout })

function reconcileGuests(descriptors: readonly DesktopBrowserGuestDescriptor[] | null): void {
  if (!mounted || !descriptors)
    return

  const nextSessionIds = new Set(descriptors.map(descriptor => descriptor.sessionId))
  for (const [sessionId, entry] of guests) {
    if (!nextSessionIds.has(sessionId)) {
      removeGuest(entry)
      guests.delete(sessionId)
    }
  }
  for (const descriptor of descriptors) {
    const entry = guests.get(descriptor.sessionId)
    if (entry)
      entry.descriptor = descriptor
    else
      createGuest(descriptor)
  }
  scheduleLayout()
}

function createGuest(descriptor: DesktopBrowserGuestDescriptor): void {
  const host = hostElement.value
  if (!host)
    return

  const element = document.createElement('div')
  const entry: BrowserGuestEntry = { descriptor, element, layout: null, geometry: hiddenSurfaceGeometry, pageId: null, previous: null }
  element.className = 'desktop-browser-guest-host__guest'
  element.dataset.browserSessionId = descriptor.sessionId
  guests.set(descriptor.sessionId, entry)
  host.append(element)
}

function layoutOptions(entry: BrowserGuestEntry, surface?: BrowserGuestSurface): SurfaceLayoutOptions {
  return {
    anchor: surface?.element ?? null,
    visible: !!surface,
    interactive: false,
    retainSizeWhenHidden: true,
    layer: 'content',
    onLayout: (geometry) => {
      if (surface !== surfaces.get(entry.descriptor.sessionId))
        return
      entry.geometry = geometry
      entry.measuredSurface = surface
      void present(entry)
    },
  }
}

function observeOverlays(doc: Document, name: string): () => void {
  const detachOverlay = attachContentOverlay(doc, name)
  const owner = doc.defaultView!
  let frame = 0
  const schedule = () => {
    if (!mounted || frame)
      return
    frame = owner.requestAnimationFrame(() => {
      frame = 0
      for (const entry of guests.values()) {
        if (entry.element.ownerDocument === doc)
          void present(entry)
      }
    })
  }
  const observer = new owner.MutationObserver((records) => {
    if (records.some(record => !(record.target instanceof owner.Element) || !record.target.closest('[data-browser-session-id]')))
      schedule()
  })
  observer.observe(doc.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style', 'hidden', 'inert', 'open', 'role', 'aria-modal'] })
  doc.addEventListener('transitionend', schedule, true)
  doc.addEventListener('animationend', schedule, true)
  return () => {
    detachOverlay()
    observer.disconnect()
    owner.cancelAnimationFrame(frame)
    doc.removeEventListener('transitionend', schedule, true)
    doc.removeEventListener('animationend', schedule, true)
  }
}

async function present(entry: BrowserGuestEntry): Promise<void> {
  const location = presentations.location(entry.descriptor.sessionId)
  if (!presentationId || location === 'window' || guests.get(entry.descriptor.sessionId) !== entry)
    return
  const pageId = entry.descriptor.pageId
  if (!pageId)
    return
  const { bounds, clip: viewport } = entry.geometry
  const surface = surfaces.get(entry.descriptor.sessionId)
  const doc = entry.element.ownerDocument
  if (surface && (entry.measuredSurface !== surface || surface.element.ownerDocument !== doc))
    return
  const selected = location === 'main' && surface?.pageId === pageId && entry.geometry.visible
  const bottom = selected ? surface.controlBar?.getBoundingClientRect().bottom : undefined
  const inset = bottom === undefined ? 0 : Math.min(viewport.height, Math.max(0, bottom - viewport.y))
  const clip = { ...viewport, y: viewport.y + inset, height: viewport.height - inset }
  const covered = selected && browserSurfaceOccluded(clip, doc)
  const visible = selected && clip.height > 0 && !covered
  const geometry = JSON.stringify({ pageId, bounds, clip, visible, covered })
  if (entry.previous?.geometry === geometry && entry.previous.surface === surface)
    return
  const request = { geometry, surface }
  entry.previous = request
  const current = () => mounted && guests.get(entry.descriptor.sessionId) === entry && entry.previous === request && surfaces.get(entry.descriptor.sessionId) === surface
  const input = { presentationId, revision: ++revision, nativeName: entry.nativeName, sessionId: entry.descriptor.sessionId, pageId, visible, occluded: covered, bounds, clip }
  try {
    entry.pageId = pageId
    if (covered) {
      const [snapshot] = await Promise.all([props.api.present({ ...input, previewOnly: true }).catch(() => null), props.api.present(input)])
      if (!current())
        return
      if (snapshot) {
        const image = doc.createElement('img')
        image.alt = ''
        image.className = 'absolute inset-0 block h-full w-full pointer-events-none'
        image.src = snapshot
        const decoded = await image.decode().then(() => true, () => false)
        if (!current())
          return
        if (decoded) {
          clearPreview(entry)
          surface.element.append(image)
          entry.preview = image
        }
      }
      return
    }
    await props.api.present(input)
    if (current() && visible) {
      surface.onPresented()
      if (entry.preview) {
        await afterPreviewPaint(doc)
        if (current())
          clearPreview(entry)
      }
    }
  }
  catch {
    if (entry.previous === request)
      entry.previous = null
  }
}

function afterPreviewPaint(doc: Document): Promise<void> {
  const owner = doc.defaultView!
  return new Promise(resolve => owner.requestAnimationFrame(() => owner.requestAnimationFrame(() => resolve())))
}

function clearPreview(entry: BrowserGuestEntry): void {
  entry.preview?.remove()
  entry.preview = undefined
}

function removeGuest(entry: BrowserGuestEntry): void {
  clearPreview(entry)
  entry.layout?.dispose()
  if (presentationId && entry.pageId && presentations.location(entry.descriptor.sessionId) !== 'window') {
    void props.api.present({ presentationId, revision: ++revision, nativeName: entry.nativeName, sessionId: entry.descriptor.sessionId, pageId: entry.pageId, ...hiddenSurfaceGeometry }).catch(() => {})
  }
  entry.element.remove()
}

function scheduleLayout(): void {
  const documents = new Map<Document, string>()
  for (const entry of guests.values()) {
    const surface = surfaces.get(entry.descriptor.sessionId)
    const doc = surface?.element.ownerDocument ?? document
    const foreign = doc !== document
    const nativeName = foreign && surface ? contextWindowName(surface.element) : undefined
    if (foreign && !nativeName)
      continue
    if (surface && doc.defaultView)
      documents.set(doc, nativeName ?? 'main')
    if (entry.element.ownerDocument !== doc) {
      entry.layout?.dispose()
      entry.layout = null
      clearPreview(entry)
      entry.geometry = hiddenSurfaceGeometry
      entry.measuredSurface = undefined
      const container = foreign ? doc.body : hostElement.value
      container?.append(entry.element)
    }
    entry.nativeName = nativeName
    const options = layoutOptions(entry, surface)
    if (entry.layout)
      entry.layout.update(options)
    else
      entry.layout = props.layout.attach(entry.element, options)
  }
  for (const [doc, stop] of observations) {
    if (!documents.has(doc)) {
      stop()
      observations.delete(doc)
    }
  }
  for (const [doc, name] of documents) {
    if (!observations.has(doc))
      observations.set(doc, observeOverlays(doc, name))
  }
  props.layout.invalidate()
}
</script>

<template>
  <div
    ref="hostElement"
    class="desktop-browser-guest-host contents"
    data-testid="desktop-browser-guest-host"
  />
</template>
