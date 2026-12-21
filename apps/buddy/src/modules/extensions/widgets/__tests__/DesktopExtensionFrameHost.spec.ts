// @vitest-environment jsdom
import type { ExtensionApi, ExtensionStatus } from '@buddy-shared/extensions/extensionApi'
import type { ExtensionContext } from '../../extensionContext'
import type { ExtensionViews } from '../useExtensionViews'
import type { SurfaceLayout } from '@/shared/ui/surfaces/surfaceLayout'
import { extensionManifestSchema } from '@buddy-shared/extensions/extensionManifest'
import { afterEach, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, shallowRef } from 'vue'
import { SemanticAnchorRegistry } from '@/workbench/browser/surfaces/SemanticAnchorRegistry'
import { ContributionRegistry } from '@/workbench/services/ContributionRegistry'
import { WorkbenchController } from '@/workbench/services/WorkbenchController'
import { useProvideExtensionContext } from '../../extensionContext'
import { useExtensionUiContributions } from '../../state/useExtensionUiContributions'
import DesktopExtensionFrameHost from '../DesktopExtensionFrameHost.vue'
import { useExtensionViews } from '../useExtensionViews'

const disposables: (() => void)[] = []
afterEach(() => {
  disposables.splice(0).reverse().forEach(dispose => dispose())
  vi.restoreAllMocks()
})

function fixture() {
  const installed = shallowRef<ExtensionStatus[]>(['tests.first', 'tests.second'].map(id => ({ manifest: extensionManifestSchema.parse({ schemaVersion: 1, id, name: id, version: '1.0.0', apiVersion: 4, engines: { lexora: '*' }, contributes: {} }), revision: 'first', enabled: true, compatible: true, development: false, pending: null, state: 'active', generation: crypto.randomUUID(), error: null, activationMs: null, logs: [] })))
  const viewRequest = vi.fn<ExtensionApi['viewRequest']>().mockResolvedValue(null)
  const api: Partial<ExtensionApi> = {
    openView: async input => ({ id: input.viewId, extensionId: input.extensionId, generation: installed.value.find(item => item.manifest.id === input.extensionId)!.generation!, token: crypto.randomUUID(), url: 'about:blank' }),
    closeView: async () => {},
    viewRequest,
  }
  const rect = { x: 0, y: 0, width: 100, height: 100 }
  const leases = new Set<() => void>()
  const layout: SurfaceLayout = { attach: (_, options) => {
    const present = () => options.onLayout?.({ visible: true, bounds: rect, clip: rect })
    leases.add(present)
    return { update: () => {}, dispose: () => leases.delete(present) }
  }, invalidate: () => {} }
  const controller = new WorkbenchController(new ContributionRegistry())
  const root = document.body.appendChild(document.createElement('div'))
  const owner = shallowRef(document)
  let views!: ExtensionViews
  const app = createApp({ setup() {
    views = useExtensionViews(api as ExtensionApi, installed, shallowRef({}))
    useProvideExtensionContext({ settingsLocation: () => null, state: { installed, api } as ExtensionContext['state'], views, ui: useExtensionUiContributions(installed, controller.configuration), anchors: new SemanticAnchorRegistry(), workbench: shallowRef({ values: {}, pages: [] }), language: shallowRef('en-US'), themeColors: shallowRef({}), isDark: shallowRef(false), endInteraction: () => {}, focusView: () => {}, authoring: { author: shallowRef(''), save: async () => true }, startCreation: async () => {} })
    return () => h(DesktopExtensionFrameHost, { layout, resolveDocument: () => owner.value })
  } })
  app.mount(root)
  disposables.push(() => {
    app.unmount()
    root.remove()
    expect(leases.size).toBe(0)
  })
  async function show(extensionId = 'tests.first') {
    const input = { extensionId, viewId: crypto.randomUUID(), viewType: `${extensionId}.view`, resource: null, state: {}, stateVersion: 1 }
    views.show(input, root, true)
    const surface = views.surfaces.get(input.viewId)!
    const frame = () => owner.value.querySelector<HTMLIFrameElement>(`iframe[data-extension-view="${input.viewId}"]`)!
    await vi.waitFor(() => expect(frame()).toBeTruthy())
    return { input, surface, frame, session: surface.session! }
  }
  return { show, root, views, owner, leases, viewRequest }
}

function post(target: Window, source: Window, token: string, method: string, ports: MessagePort[] = [], params = {}) {
  const id = crypto.randomUUID()
  target.dispatchEvent(new MessageEvent('message', { source, ports, data: { channel: 'lexora-extension', token, id, method, params } }))
  return id
}

async function connect(frame: HTMLIFrameElement, token: string) {
  const { port1, port2 } = new MessageChannel()
  const replies: { id?: string, event?: { type: string } }[] = []
  port1.onmessage = event => replies.push(event.data)
  disposables.push(() => port1.close())
  const request = async (method: string, ports?: MessagePort[], params = {}) => {
    const id = post(frame.ownerDocument.defaultView!, frame.contentWindow!, token, method, ports, params)
    return vi.waitFor(() => {
      const result = replies.find(reply => reply.id === id)
      expect(result).toBeDefined()
      return result
    })
  }
  expect(await request('bootstrap', [port2])).toMatchObject({ token, ok: true })
  return { request, replies, close: () => port1.close(), events: (type: string) => replies.filter(reply => reply.event?.type === type) }
}

it('scopes broadcasts by extension and generation and header actions by exact view session', async () => {
  const { views, show, leases } = fixture()
  const first = await show()
  const second = await show()
  const other = await show('tests.second')
  const clients = await Promise.all([first, second, other].map(({ frame, session }) => connect(frame(), session.token)))
  const { extensionId, generation, id, token } = first.session
  const message = { action: 'increment', amount: 1 }
  views.broadcast(extensionId, crypto.randomUUID(), { action: 'obsolete' })
  views.broadcast(extensionId, generation, message)
  for (const present of leases) present()
  first.surface.settingsHeaderActionsEnabled = true
  first.surface.ready = true
  expect(views.setSettingsHeaderActions(id, generation, token, [{ id: 'downloads', title: 'Downloads' }])).toBe(true)
  expect(views.activateSettingsHeaderAction(id, generation, token, 'downloads')).toBe(true)
  first.surface.visible = false
  expect(views.activateSettingsHeaderAction(id, generation, token, 'downloads')).toBe(false)
  await Promise.all(clients.map(client => client.request('events.snapshot')))
  expect(clients.map(client => client.events('view:message:received'))).toMatchObject([
    [{ channel: 'lexora-extension', token, streamId: expect.any(String), sequence: expect.any(Number), event: { data: { message } } }],
    [{ token: second.session.token, event: { data: { message } } }],
    [],
  ])
  expect(clients.map(client => client.events('view:settings-header-action:activated'))).toMatchObject([
    [{ token, event: { data: { id: 'downloads' } } }],
    [],
    [],
  ])
})

it('allows clipboard writes only from a focused visible ready frame and preserves accepted results after focus changes', async () => {
  const { show, leases, viewRequest } = fixture()
  const { frame, session, surface } = await show()
  const client = await connect(frame(), session.token)
  const write = () => client.request('clipboard.write')
  viewRequest.mockClear()
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  for (const present of leases) present()
  frame().focus()
  const denied = { ok: false, value: 'EXTENSION_CLIPBOARD_UNAVAILABLE' }
  expect(await write()).toMatchObject(denied)
  surface.ready = true
  surface.visible = false
  expect(await write()).toMatchObject(denied)
  surface.visible = true
  frame().blur()
  expect(await write()).toMatchObject(denied)
  expect(viewRequest).not.toHaveBeenCalled()
  frame().focus()
  viewRequest.mockImplementationOnce(async () => {
    frame().blur()
    return null
  })
  expect(await write()).toMatchObject({ ok: true, value: null })
})

it('protects pending state and concurrent file transfers until completion or cancellation', async () => {
  const { show, viewRequest, leases } = fixture()
  const { frame, session, surface } = await show()
  const { request } = await connect(frame(), session.token)
  for (const present of leases) present()
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  const saving = Promise.withResolvers<null>()
  viewRequest.mockReturnValueOnce(saving.promise)
  const checkpoint = request('view.setState')
  expect(surface.pendingWrites?.size).toBe(1)
  saving.resolve(null)
  await checkpoint
  expect(surface.pendingWrites?.size).toBe(0)
  viewRequest.mockResolvedValueOnce('export').mockResolvedValueOnce('document').mockResolvedValueOnce('created')
  await request('resources.beginSave')
  await request('documents.beginWrite')
  await request('resources.beginCreate')
  await request('resources.writeChunk', [], { id: 'created' })
  await request('documents.writeChunk', [], { id: 'document' })
  expect(surface.pendingWrites?.size).toBe(3)
  await request('resources.cancelSave', [], { id: 'export' })
  await request('resources.commitSave', [], { id: 'created' })
  expect(surface.pendingWrites?.size).toBe(1)
  await request('documents.commitWrite', [], { id: 'document' })
  expect(surface.pendingWrites?.size).toBe(0)
  viewRequest.mockRejectedValueOnce(new Error('EXTENSION_STATE_SAVE_FAILED'))
  expect(await request('view.setState')).toMatchObject({ ok: false })
  expect(surface.pendingWrites?.size).toBe(0)
})

it('reconnects after a document reload and drops late replies from the old port', async () => {
  const { show, viewRequest } = fixture()
  const { frame, session, surface } = await show()
  const first = await connect(frame(), session.token)
  await first.request('view.ready')
  surface.documentInfo = { title: 'First', dirty: false }
  const pending = Promise.withResolvers<null>()
  viewRequest.mockReturnValueOnce(pending.promise)
  const id = post(window, frame().contentWindow!, session.token, 'view.ready')
  const creation = Promise.withResolvers<string>()
  viewRequest.mockReturnValueOnce(creation.promise)
  post(window, frame().contentWindow!, session.token, 'resources.beginCreate')
  first.close()
  await vi.waitFor(() => expect(surface.ready).toBe(false))
  expect(surface.documentInfo).toBeUndefined()
  const second = await connect(frame(), session.token)
  pending.resolve(null)
  creation.resolve('late-upload')
  await second.request('events.snapshot')
  expect(surface.pendingWrites?.size).toBe(0)
  expect(viewRequest).toHaveBeenCalledWith(session.id, session.generation, session.token, 'resources.cancelSave', { id: 'late-upload' })
  expect(surface.ready).toBe(false)
  expect(second.replies.some(reply => reply.id === id)).toBe(false)
  await second.request('view.ready')
  expect(surface.ready).toBe(true)
})

it('routes only the current frame to its registered document and keeps inactive tabs there while parked', async () => {
  const child = document.body.appendChild(document.createElement('iframe'))
  disposables.push(() => child.remove())
  const { owner, views, root, leases, show, viewRequest } = fixture()
  const { input, surface, frame, session } = await show()
  const original = frame()
  const oldSource = original.contentWindow!
  await connect(original, session.token)
  surface.ready = true
  owner.value = child.contentDocument!
  await nextTick()
  const current = frame()
  expect(original.isConnected).toBe(false)
  expect(current.ownerDocument).toBe(child.contentDocument)
  expect(surface.ready).toBe(false)
  expect(surface.session).toBe(session)
  expect(leases.size).toBe(1)
  viewRequest.mockClear()
  const { port1, port2 } = new MessageChannel()
  const host = child.contentWindow!
  const source = current.contentWindow!
  post(window, source, session.token, 'bootstrap', [port2])
  post(host, oldSource, session.token, 'bootstrap', [port2])
  post(host, source, crypto.randomUUID(), 'bootstrap', [port2])
  post(host, source, session.token, 'test.request')
  expect(viewRequest).not.toHaveBeenCalled()
  const client = await connect(current, session.token)
  post(host, source, session.token, 'bootstrap', [port2])
  expect(await client.request('test.request')).toMatchObject({ token: session.token, ok: true })
  port1.close()
  port2.close()
  surface.ready = true
  views.show(input, root, false)
  await nextTick()
  expect(frame()).toBe(current)
  expect(surface.ready).toBe(true)
  owner.value = document
  await nextTick()
  expect(current.isConnected).toBe(false)
  expect(frame().ownerDocument).toBe(document)
  expect(surface.ready).toBe(false)
  await connect(frame(), session.token)
  viewRequest.mockClear()
  post(window, source, session.token, 'test.request')
  post(host, frame().contentWindow!, session.token, 'test.request')
  expect(viewRequest).not.toHaveBeenCalled()
})
