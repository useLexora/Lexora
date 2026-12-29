<script setup lang="ts">
import type { ExtensionViewSession } from '@buddy-shared/extensions/extensionApi'
import type { ExtensionViewHostMessage, ExtensionViewNotification } from '@buddy-shared/extensions/extensionEvents'
import type { ViewEnvironment } from '@buddy-shared/extensions/extensionViewEvents'
import type { JsonValue } from '@buddy-shared/workbench/workbenchState'
import type { AnchorGeometry, MountGeometry } from '@buddy-shared/workbench/workbenchUi'
import type { ExtensionSurface } from './useExtensionViews'
import type { SurfaceLayout, SurfaceLayoutLease, SurfaceLayoutOptions } from '@/shared/ui/surfaces/surfaceLayout'
import { extensionDataObserveRequestSchema, extensionDataOpenChangeSchema, extensionDataReadRequestSchema, extensionDataUnobserveRequestSchema } from '@buddy-shared/extensions/extensionData'
import { repositoryActionSchema } from '@buddy-shared/spaces/repository'
import { onMounted, onScopeDispose, useTemplateRef, watch } from 'vue'
import { desktopFileIconSnapshot } from '@/theme/desktopFileIconState'
import { SurfaceHitRegions } from '@/workbench/browser/surfaces/SurfaceHitRegions'
import { createExtensionDataClient, extensionDataGrants } from '../data/createExtensionDataClient'
import { useExtensionContext } from '../extensionContext'
import { extensionDisplay } from '../extensionDisplay'
import { extensionErrorCode } from '../state/useExtensionState'
import { ExtensionCloseRequests } from './ExtensionCloseRequests'
import { ExtensionReferenceRequests } from './ExtensionReferenceRequests'
import { ExtensionViewProjection } from './ExtensionViewProjection'
import { createExtensionWorkspace } from './extensionWorkspace'
import { resolveViewFileIcons } from './resolveViewFileIcons'
import { useExtensionFrameEvents } from './useExtensionFrameEvents'

interface Frame {
  element: HTMLIFrameElement
  replies?: MessagePort
  surface: ExtensionSurface
  layout: SurfaceLayoutLease
  hitRegions: SurfaceHitRegions | null
  geometry: AnchorGeometry | null
  mount: MountGeometry | null
  visible: boolean
  projection: ExtensionViewProjection
  data: ReturnType<typeof createExtensionDataClient>
  workspace: ReturnType<typeof createExtensionWorkspace>
  started: number
  ping: { id: string, time: number } | null
}
const props = defineProps<{ layout: SurfaceLayout, resolveDocument: (viewId: string) => Document | null }>()
const context = useExtensionContext()
const { state, views, endInteraction, focusView, language, isDark, themeColors, workbench } = context
const root = useTemplateRef<HTMLElement>('root')
const frames = new Map<string, Frame>()
function frameTitle(id: string) {
  const manifest = state.installed.value.find(item => item.manifest.id === id)?.manifest
  return manifest ? extensionDisplay(manifest, language.value).name : id
}
const closeRequests = new ExtensionCloseRequests((session, message) => {
  const frame = frames.get(session.token)
  if (frame?.surface.session === session)
    send(session.token, frame, message)
}, (session) => {
  const frame = frames.get(session.token)
  return frame?.surface.session === session && frame.surface.ready && !frame.surface.error
})
onScopeDispose(views.onBeforeClose((session, signal) => closeRequests.request(session, signal)))
const referenceRequests = new ExtensionReferenceRequests((session, message) => {
  const frame = frames.get(session.token)
  if (frame?.surface.session === session)
    send(session.token, frame, message)
}, (session) => {
  const frame = frames.get(session.token)
  return !!frame?.visible && frame.surface.session === session && frame.surface.visible && frame.surface.eligible && frame.surface.ready && !frame.surface.error
})
onScopeDispose(views.onReferenceReveal((session, input, signal) => referenceRequests.request(session, input, signal)))
onScopeDispose(views.onSettingsHeaderAction((session, id) => {
  const frame = frames.get(session.token)
  if (frame?.surface.session === session && frame.visible && frame.element.ownerDocument.visibilityState === 'visible')
    notify(session.token, frame, { type: 'view:settings-header-action:activated', data: { id } })
}))
function isOverlay(surface: ExtensionSurface) {
  const item = state.installed.value.find(item => item.manifest.id === surface.input.extensionId)
  return !!item?.manifest.permissions.windowEffects && (!!surface.anchor || item.manifest.contributes.views.some(view => view.id === surface.input.viewType && view.location === 'window-overlay'))
}
function send(token: string, frame: Frame, data: ExtensionViewHostMessage) {
  frame.replies?.postMessage({ channel: 'lexora-extension', token, ...data })
}
function notify(_token: string, frame: Frame, event: ExtensionViewNotification) {
  frame.projection.publish(event)
}
function environment(): ViewEnvironment {
  return { language: language.value, colorScheme: isDark.value ? 'dark' : 'light', colors: themeColors.value, themeRevision: context.themeRevision?.value ?? 0, fileIconRevision: desktopFileIconSnapshot.value.revision }
}
const projections = useExtensionFrameEvents({ context, frames, environment, isOverlay })
const owners = new Set<Document>()
function trackOwners(next: Set<Document>) {
  for (const doc of owners) {
    if (next.has(doc))
      continue
    doc.defaultView?.removeEventListener('message', receive)
    doc.defaultView?.removeEventListener('blur', focused)
    doc.removeEventListener('visibilitychange', visibilityChanged)
    owners.delete(doc)
  }
  for (const doc of next) {
    if (owners.has(doc))
      continue
    doc.defaultView?.addEventListener('message', receive)
    doc.defaultView?.addEventListener('blur', focused)
    doc.addEventListener('visibilitychange', visibilityChanged)
    owners.add(doc)
  }
}
function resetDocument(frame: Frame) {
  const { surface } = frame
  surface.ready = false
  delete surface.documentInfo
  surface.settingsHeaderActions = []
  surface.regions = []
  for (const cancel of surface.pendingWrites?.values() ?? [])
    cancel?.()
}
function disposeFrame(frame: Frame) {
  frame.replies?.close()
  frame.workspace.dispose()
  frame.data.dispose()
  frame.projection.dispose()
  frame.hitRegions?.dispose()
  frame.layout.dispose()
  frame.element.remove()
}
function visibilityChanged() {
  for (const [token, frame] of frames) notify(token, frame, { type: 'view:visibility:changed', data: { visible: frame.visible && frame.element.ownerDocument.visibilityState === 'visible' } })
}
function sync() {
  if (!root.value)
    return
  const documents = new Map<string, Document>()
  for (const surface of views.surfaces.values()) {
    if (!surface.session)
      continue
    const owner = props.resolveDocument(surface.input.viewId)
    if (owner)
      documents.set(surface.session.token, owner)
  }
  trackOwners(new Set(documents.values()))
  for (const [token, frame] of frames) {
    const target = documents.get(token)
    if (target === frame.element.ownerDocument)
      continue
    frames.delete(token)
    if (frame.surface.session?.token === token)
      resetDocument(frame)
    disposeFrame(frame)
  }
  for (const surface of views.surfaces.values()) {
    const session = surface.session
    if (!session)
      continue
    const owner = documents.get(session.token)
    if (!owner)
      continue
    const overlay = isOverlay(surface)
    const options: SurfaceLayoutOptions = {
      anchor: surface.element,
      visible: surface.visible && surface.eligible,
      interactive: !overlay && surface.interactionMode !== 'regions',
      layer: overlay ? 'decoration' : 'content',
      onLayout: ({ visible, bounds: { width, height } }) => {
        const frame = frames.get(session.token)
        if (!frame)
          return
        if (frame.visible !== visible) {
          frame.visible = visible
          notify(session.token, frame, { type: 'view:visibility:changed', data: { visible: frame.visible && frame.element.ownerDocument.visibilityState === 'visible' } })
        }
        if (surface.mount) {
          const bounds = surface.mount.element.getBoundingClientRect()
          const rect = surface.element.getBoundingClientRect()
          const mount = { target: surface.mount.target, instanceId: surface.mount.instanceId, visible, width: bounds.width, height: bounds.height, rect: { x: rect.left - bounds.left, y: rect.top - bounds.top, width, height } }
          if (JSON.stringify(mount) !== JSON.stringify(frame.mount)) {
            frame.mount = mount
            notify(session.token, frame, { type: 'view:mount:changed', data: { mount } })
          }
        }
        else if (frame.mount?.visible) {
          frame.mount = { ...frame.mount, visible: false, rect: { ...frame.mount.rect, width: 0, height: 0 } }
          notify(session.token, frame, { type: 'view:mount:changed', data: { mount: frame.mount } })
        }
        if (!surface.anchor)
          return
        const next = { kind: surface.anchor.kind, visible, width, height }
        if (JSON.stringify(next) !== JSON.stringify(frame.geometry)) {
          frame.geometry = next
          notify(session.token, frame, { type: 'view:anchor:changed', data: { anchor: next } })
        }
      },
    }
    const existing = frames.get(session.token)
    if (existing) {
      if (!options.visible)
        existing.workspace.reset()
      existing.surface = surface
      existing.layout.update(options)
      existing.hitRegions?.update({ ...options, visible: options.visible && surface.ready, onLayout: undefined }, surface.regions)
      continue
    }
    const container = owner === root.value.ownerDocument ? root.value : owner.body
    const element = owner.createElement('iframe')
    element.setAttribute('sandbox', 'allow-scripts allow-forms')
    element.setAttribute('referrerpolicy', 'no-referrer')
    element.setAttribute('allow', 'camera \'none\'; microphone \'none\'; geolocation \'none\'; clipboard-read \'none\'; clipboard-write \'none\'; fullscreen \'none\'')
    element.title = frameTitle(session.extensionId)
    element.dataset.extensionView = session.id
    if (overlay)
      element.dataset.extensionOverlay = session.extensionId
    element.style.cssText = 'position:fixed;border:0;visibility:hidden;left:-10000px;width:1px;height:1px'
    const hitRegions = surface.interactionMode === 'regions'
      ? new SurfaceHitRegions(props.layout, { ...options, visible: false }, (activation) => {
          const frame = frames.get(session.token)
          if (frame?.visible && frame.surface.ready && frame.surface.eligible)
            notify(session.token, frame, { type: 'interaction:activated', data: { regionId: activation.id, x: activation.x, y: activation.y } })
        })
      : null
    const projection = new ExtensionViewProjection({ workbench: workbench.value, environment: environment(), visible: false, anchor: null, mount: null, control: surface.control?.snapshot() ?? null, data: {} }, { decoration: overlay, control: !!surface.control, interaction: !!surface.input.interactionId, data: extensionDataGrants(context, surface) })
    const data = createExtensionDataClient(context, surface, update => projection.publish({ type: 'data:changed', data: update }))
    const workspace = createExtensionWorkspace(context, surface, event => projection.publish(event))
    const frame: Frame = { data, workspace, element, hitRegions, surface, layout: props.layout.attach(element, options), geometry: null, mount: null, visible: false, projection, started: performance.now(), ping: null }
    projection.onDidChange(event => send(session.token, frame, event))
    frames.set(session.token, frame)
    element.src = session.url
    container.append(element)
    if (hitRegions) {
      container.append(hitRegions.element)
      hitRegions.update({ ...options, visible: options.visible && surface.ready }, surface.regions)
    }
  }
  referenceRequests.reconcile()
  closeRequests.reconcile()
  props.layout.invalidate()
}
function assertFocusedView(frame: Frame, errorCode: string) {
  const document = frame.element.ownerDocument
  if (!frame.visible || !frame.surface.visible || !frame.surface.eligible || !frame.surface.active || !frame.surface.ready || frame.surface.error || isOverlay(frame.surface) || document.visibilityState !== 'visible' || !document.hasFocus() || document.activeElement !== frame.element)
    throw new Error(errorCode)
}
const uploadCancellation = new Map([
  ['resources.beginSave', 'resources.cancelSave'],
  ['resources.beginCreate', 'resources.cancelSave'],
  ['documents.beginWrite', 'documents.cancelWrite'],
])
async function viewRequest(surface: ExtensionSurface, session: ExtensionViewSession, method: string, params: JsonValue, current: () => boolean) {
  const request = (action = method, input = params) => state.api.viewRequest(session.id, session.generation, session.token, action, input)
  const cancel = uploadCancellation.get(method)
  const finish = ['resources.commitSave', 'resources.cancelSave', 'documents.commitWrite', 'documents.cancelWrite'].includes(method)
  if (!cancel && !finish && method !== 'view.setState' && method !== 'view.setDocumentInfo')
    return request()
  const writes = surface.pendingWrites ??= new Map()
  const pending = Symbol('pending-write')
  writes.set(pending, null)
  if (finish && params && typeof params === 'object' && 'id' in params && typeof params.id === 'string')
    writes.delete(params.id)
  try {
    const result = await request()
    if (cancel && typeof result === 'string') {
      const abort = () => {
        writes.delete(result)
        void request(cancel, { id: result }).catch(() => {})
      }
      if (current())
        writes.set(result, abort)
      else
        abort()
    }
    return result
  }
  finally {
    writes.delete(pending)
  }
}
async function receive(event: MessageEvent) {
  const data = event.data
  if (!data || data.channel !== 'lexora-extension' || typeof data.token !== 'string')
    return
  const frame = frames.get(data.token)
  const session = frame?.surface.session
  if (!frame || !session || !frame.element.isConnected || (event.currentTarget as Window).document !== frame.element.ownerDocument
    || !event.source || event.source !== frame.element.contentWindow) {
    return
  }
  const replies = frame.replies ?? event.ports[0]
  if (!replies)
    return
  const current = () => frames.get(session.token) === frame && frame.surface.session === session && frame.replies === replies
  if (data.method === 'bootstrap') {
    if (frame.replies || event.ports.length !== 1 || typeof data.id !== 'string' || !/^[\da-f-]{36}$/.test(data.id))
      return
    frame.replies = replies
    replies.addEventListener('close', () => {
      if (!current())
        return
      delete frame.replies
      frame.started = performance.now()
      frame.ping = null
      frame.workspace.reset()
      frame.data.clearObservations()
      resetDocument(frame)
      sync()
    }, { once: true })
    replies.start()
  }
  else if (event.ports.length) {
    return
  }
  const document = frame.element.ownerDocument
  if (data.closeResult) {
    closeRequests.receive(session, data.closeResult)
    return
  }
  if (data.referenceResult) {
    referenceRequests.receive(session, data.referenceResult)
    return
  }
  if (data.endInteraction === true && frame.surface.input.interactionId) {
    endInteraction(frame.surface.input.interactionId)
    return
  }
  if (typeof data.pong === 'string' && data.pong === frame.ping?.id) {
    frame.ping = null
    return
  }
  if (data.dismiss === true && frame.surface.ready && frame.surface.visible && frame.surface.control) {
    frame.surface.control.dismiss()
    return
  }
  if (typeof data.id !== 'string' || !/^[\da-f-]{36}$/.test(data.id) || typeof data.method !== 'string')
    return
  let value: unknown
  let ok = false
  try {
    if (data.method === 'clipboard.read' || data.method === 'clipboard.write')
      assertFocusedView(frame, 'EXTENSION_CLIPBOARD_UNAVAILABLE')
    if ((['resources.pickFiles', 'resources.pickDirectory', 'resources.beginSave', 'documents.pick', 'references.add', 'references.capture', 'references.commit'].includes(data.method) || (data.method === 'documents.beginWrite' && data.params?.mode === 'saveAs')) && (!frame.visible || document.visibilityState !== 'visible' || !document.hasFocus()))
      throw new Error('EXTENSION_RESOURCE_PICKER_UNAVAILABLE')
    if (data.method === 'events.snapshot') {
      frame.data.refresh()
      projections.refresh(frame)
      value = frame.projection.synchronization
    }
    else if (data.method === 'view.resolveFileIcons') {
      value = await resolveViewFileIcons(data.params)
    }
    else if (data.method.startsWith('workspace.')) {
      value = await frame.workspace.request(data.method, data.params, () => assertFocusedView(frame, 'EXTENSION_METHOD_DENIED'))
    }
    else if (data.method === 'data.applyChange') {
      assertFocusedView(frame, 'EXTENSION_METHOD_DENIED')
      if (!frame.element.ownerDocument.defaultView?.navigator.userActivation.isActive)
        throw new Error('EXTENSION_METHOD_DENIED')
      value = await frame.data.applyChange(repositoryActionSchema.parse(data.params))
    }
    else if (data.method === 'data.openChange') {
      assertFocusedView(frame, 'EXTENSION_METHOD_DENIED')
      const { path, mode } = extensionDataOpenChangeSchema.parse(data.params)
      value = await frame.data.openChange(path, mode)
    }
    else if (data.method === 'data.read') {
      value = await frame.data.read(extensionDataReadRequestSchema.parse(data.params))
    }
    else if (data.method === 'data.observe') {
      frame.data.observe(extensionDataObserveRequestSchema.parse(data.params))
      value = null
    }
    else if (data.method === 'data.unobserve') {
      frame.data.unobserve(extensionDataUnobserveRequestSchema.parse(data.params).id)
      value = null
    }
    else {
      value = await viewRequest(frame.surface, session, data.method, data.params, current)
    }
    if (!current())
      return
    if (data.method === 'clipboard.read')
      assertFocusedView(frame, 'EXTENSION_CLIPBOARD_UNAVAILABLE')
    if (data.method === 'bootstrap' && value && typeof value === 'object') {
      projections.refresh(frame)
      const { snapshot, ...eventCursor } = frame.projection.synchronization
      value = { ...value, ...snapshot, eventCursor, dataSources: extensionDataGrants(context, frame.surface) }
    }
    if (data.method === 'view.ready') {
      frame.surface.ready = true
      sync()
    }
    if (data.method === 'view.failed') {
      views.fail(frame.surface, 'EXTENSION_VIEW_FAILED')
      return
    }
    ok = true
  }
  catch (error) {
    value = extensionErrorCode(error)
  }
  if (current())
    send(session.token, frame, { id: data.id, ok, value })
}
function focused(event: Event) {
  const owner = (event.currentTarget as Window).document
  queueMicrotask(() => {
    for (const { element, surface } of frames.values()) {
      if (element.ownerDocument === owner && owner.activeElement === element)
        focusView(surface.input.viewId)
    }
  })
}
let heartbeat: ReturnType<typeof setInterval> | undefined
let lastCheck = performance.now()
function checkHealth() {
  const now = performance.now()
  const suspended = now - lastCheck > 3000
  lastCheck = now
  for (const [token, frame] of frames) {
    if (suspended || frame.element.ownerDocument.visibilityState !== 'visible') {
      frame.started = now
      frame.ping = null
      continue
    }
    if (!frame.surface.ready) {
      if (now - frame.started > 10000)
        views.fail(frame.surface, 'EXTENSION_VIEW_TIMEOUT')
      continue
    }
    if (!frame.surface.control)
      continue
    if (!frame.visible) {
      frame.ping = null
      continue
    }
    if (frame.ping && now - frame.ping.time > 3000) {
      views.fail(frame.surface, 'EXTENSION_VIEW_TIMEOUT')
    }
    else if (!frame.ping) {
      frame.ping = { id: crypto.randomUUID(), time: now }
      send(token, frame, { ping: frame.ping.id })
    }
  }
}
watch(language, () => {
  for (const frame of frames.values())
    frame.element.title = frameTitle(frame.surface.input.extensionId)
})
watch(() => [...views.surfaces.values()].map(surface => [surface.session, surface.element, surface.visible, surface.eligible, surface.anchor, surface.mount, props.resolveDocument(surface.input.viewId)]), sync, { flush: 'post' })
onMounted(() => {
  views.setLayout(sync)
  heartbeat = setInterval(checkHealth, 1000)
  sync()
})
onScopeDispose(() => {
  referenceRequests.dispose()
  closeRequests.dispose()
  clearInterval(heartbeat)
  views.setLayout(() => {})
  trackOwners(new Set())
  for (const frame of frames.values()) disposeFrame(frame)
  frames.clear()
})
</script>

<template>
  <div ref="root" class="extension-frames contents" data-testid="extension-frames" />
</template>
