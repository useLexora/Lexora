import type { ExtensionMcpHandler, ExtensionMcpStatus, ExtensionMcpTarget, ExtensionMcpViewResult, ExtensionMcpViewTarget } from '../../../shared/extensions/extensionCapabilities'
import type { JsonValue } from '../../../shared/workbench/workbenchState'
import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import process from 'node:process'
import { afterEach, expect, it, vi } from 'vitest'
import { createRpcRuntimePlatform } from '../../../service/src/platform/createRpcRuntimePlatform'
import { createServiceConnection } from '../../../service/src/rpc/__tests__/serviceConnectionHarness'
import { extensionMcpViewRpc } from '../../../shared/extensions/extensionCapabilities'
import { extensionMcpLaunchRpc } from '../../../shared/extensions/extensionMcpLaunch'
import { resolveBuddyPlatform } from '../../../shared/platform'
import { createChildProcessEnvironment } from '../../process/childProcessEnvironment'
import { ExtensionService } from '../ExtensionService'
import { createStore, manifest, reviewPackage } from './fixtures'

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})
const local = { contributionId: 'local' }
const ready: ExtensionMcpStatus = { enabled: true, executionConfirmed: true, status: 'ready' }
const stopped: ExtensionMcpStatus = { ...ready, status: 'idle' }

async function fixture(handlers: {
  status?: ExtensionMcpHandler
  view?: (target: ExtensionMcpViewTarget, signal?: AbortSignal) => Promise<ExtensionMcpViewResult>
} = {}) {
  const { root, store } = await createStore()
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const peer = createServiceConnection()
  cleanups.push(peer.close)
  const states = new Map<string, ExtensionMcpStatus>()
  const calls: ExtensionMcpTarget[] = []
  const read = (target: ExtensionMcpTarget) => {
    calls.push(target)
    return states.get(target.extensionId) ?? ready
  }
  const unbind = createRpcRuntimePlatform(peer.server).capabilities.bind({
    impact: async () => ({ retained: [], dependents: [] }),
    apply: async () => {},
    mcpStatus: handlers.status ?? (async target => read(target)),
    mcpView: handlers.view ?? (async (target) => {
      calls.push(target)
      return { data: target.request }
    }),
    stopMcp: async (target) => {
      states.set(target.extensionId, stopped)
      return read(target)
    },
  })
  cleanups.push(unbind)
  let broker!: (method: string, params: unknown) => Promise<JsonValue>
  const service = new ExtensionService(store, {
    createHost: (_pkg, call) => {
      broker = call
      return { call: async () => null, dispose: async () => {}, devtools: () => {} }
    },
    createView: () => ({ token: randomUUID(), url: 'lexora-extension://fixture/__view.html', dispose: () => {} }),
    workbench: async () => null,
    readText: async () => '',
    get: async () => new Response(''),
    mcp: async (method, target, signal) => {
      const rpc = extensionMcpViewRpc[method]
      return rpc.response.parse(await peer.client.request(rpc.method, target, 1000, signal))
    },
  })
  cleanups.push(() => service.dispose())
  const install = async (id: string, { interactive, overlay = false }: { interactive?: true, overlay?: boolean } = {}) => {
    const definition = manifest({
      id,
      apiVersion: 5,
      permissions: { windowEffects: overlay },
      contributes: {
        views: [{ id: `${id}.page`, title: 'Status', entry: 'view.js', location: overlay ? 'window-overlay' : 'page', resource: 'none' }],
        mcpConnectors: [
          { id: 'local', name: 'Local', transport: 'stdio', executables: { 'linux-x64': 'bin/linux-x64/local' }, args: [], ...(interactive && { interactive }) },
          { id: 'remote', name: 'Remote', transport: 'streamable-http', url: 'https://example.com/mcp', authentication: 'none' },
        ],
      },
    })
    // Header-only fixture: no executable code and no process launch.
    const header = '\x7FELF\x02\x01'.padEnd(16, '\0').concat('\x02\0>\0').padEnd(64, '\0')
    await store.install((await reviewPackage(root, store, definition, { 'bin/linux-x64/local': header })).token)
    const input = { viewId: randomUUID(), extensionId: id, viewType: `${id}.page`, resource: null, state: null, stateVersion: 1 }
    const view = await service.openView(input)
    const request = (method: string, params: unknown = local) => service.viewRequest(view.id, view.generation, view.token, method, params)
    return { input, view, request, broker, revision: store.installed[id]!.current.revision }
  }
  return { service, install, calls, unbind, peer }
}

it.runIf(process.platform === 'linux' && process.arch === 'x64')('passes the desktop name through the bundled launch contract but not other XDG variables', async () => {
  const { service, install } = await fixture()
  const { view, revision } = await install('tests.alpha')
  vi.stubEnv('XDG_CURRENT_DESKTOP', 'KDE')
  vi.stubEnv('XDG_CONFIG_HOME', '/private/config')
  cleanups.push(() => {
    vi.unstubAllEnvs()
  })
  const launch = service.prepareMcpLaunch({ ...local, extensionId: view.extensionId, revision, command: 'bin/linux-x64/local' })
  const { environment } = extensionMcpLaunchRpc.response.parse(launch)
  expect(environment.XDG_CURRENT_DESKTOP).toBe('KDE')
  expect(environment).not.toHaveProperty('XDG_CONFIG_HOME')
})

it('allows only canonical positive desktop process IDs on the launch RPC', () => {
  const valid = (pid: unknown) => extensionMcpLaunchRpc.response.safeParse({ hash: 'a'.repeat(64), environment: { LEXORA_VIEW_HOST_PID: pid } }).success
  expect(valid('1')).toBe(true)
  expect(valid('4294967295')).toBe(true)
  for (const pid of [1, null, '', '0', '01', '-1', '+1', ' 12', '12\n', '1.2', '1e3', '4294967296'])
    expect(valid(pid)).toBe(false)
})

it.runIf(process.platform === 'linux' && process.arch === 'x64')('derives the window owner PID from the desktop only for interactive launches', async () => {
  const { service, install } = await fixture()
  const interactive = await install('tests.alpha', { interactive: true })
  const ordinary = await install('tests.beta')
  vi.stubEnv('LEXORA_VIEW_HOST_PID', String(process.pid + 1))
  cleanups.push(() => {
    vi.unstubAllEnvs()
  })
  const launch = ({ view, revision }: typeof interactive) => service.prepareMcpLaunch({ ...local, extensionId: view.extensionId, revision, command: 'bin/linux-x64/local' })
  expect(launch(ordinary).environment).not.toHaveProperty('LEXORA_VIEW_HOST_PID')
  expect(extensionMcpLaunchRpc.response.parse(launch(interactive)).environment.LEXORA_VIEW_HOST_PID).toBe(String(process.pid))
  expect(() => launch({ ...interactive, revision: ordinary.revision })).toThrow('EXTENSION_SERVICE_UNAVAILABLE')
})

it.each(['linux', 'win32', 'darwin'])('passes only the desktop-supplied PID to the child on %s', (os) => {
  const platform = resolveBuddyPlatform(os)
  const source = { LEXORA_VIEW_HOST_PID: '999', lexora_view_host_pid: '998' }
  expect(createChildProcessEnvironment({ source, platform })).not.toHaveProperty('LEXORA_VIEW_HOST_PID')
  const { environment } = extensionMcpLaunchRpc.response.parse({ hash: 'a'.repeat(64), environment: { LEXORA_VIEW_HOST_PID: '123' } })
  expect(createChildProcessEnvironment({ source, platform, additions: environment }).LEXORA_VIEW_HOST_PID).toBe('123')
})

it('uses the installed package and revision, even when two packages have the same local ID', async () => {
  const { install, calls } = await fixture()
  const a = await install('tests.alpha')
  const b = await install('tests.beta')
  expect(await a.request('mcp.getStatus')).toEqual(ready)
  await expect(a.request('mcp.stop', { ...local, extensionId: b.view.extensionId, revision: b.revision })).rejects.toThrow('EXTENSION_INVALID_ARGUMENT')
  await expect(a.request('mcp.stop', { contributionId: 'remote' })).rejects.toThrow('EXTENSION_METHOD_DENIED')
  await expect(a.request('mcp.getStatus', { contributionId: 'undeclared' })).rejects.toThrow('EXTENSION_METHOD_DENIED')
  await expect(a.broker('mcp.stop', local)).rejects.toThrow('EXTENSION_METHOD_DENIED')
  await expect(a.request('mcp.start')).rejects.toThrow('EXTENSION_METHOD_DENIED')
  await expect(a.request('mcp.callTool')).rejects.toThrow('EXTENSION_METHOD_DENIED')
  expect(await a.request('mcp.stop')).toEqual(stopped)
  expect(await b.request('mcp.getStatus')).toEqual(ready)
  expect(await a.request('mcp.getStatus')).toEqual(stopped)
  const alpha = { ...local, extensionId: 'tests.alpha', revision: a.revision }
  expect(calls).toEqual([alpha, alpha, { ...local, extensionId: 'tests.beta', revision: b.revision }, alpha])
})

it('routes only opted-in interactive views to their own revision, with an opaque request object', async () => {
  const { install, calls } = await fixture()
  const a = await install('tests.alpha', { interactive: true })
  const b = await install('tests.beta')
  const decoration = await install('tests.decoration', { interactive: true, overlay: true })
  const input = { ...local, request: { action: 'refresh', filters: [1, null, false] } }
  await expect(a.request('mcp.view', input)).resolves.toEqual({ data: input.request })
  for (const denied of [b.request, decoration.request, a.broker])
    await expect(denied('mcp.view', input)).rejects.toThrow('EXTENSION_METHOD_DENIED')
  await expect(a.request('mcp.view', { ...input, contributionId: 'remote' })).rejects.toThrow('EXTENSION_METHOD_DENIED')
  for (const invalid of [local, { ...input, revision: b.revision }, { ...input, extensionId: b.view.extensionId }, { ...input, method: 'tools/call' }, { ...local, request: [] }, { ...local, request: { text: '字'.repeat(6000) } }])
    await expect(a.request('mcp.view', invalid)).rejects.toThrow('EXTENSION_INVALID_ARGUMENT')
  expect(calls).toEqual([{ ...input, extensionId: a.view.extensionId, revision: a.revision }])
})

it('allows large view data through Core RPC and rejects oversized replies', async () => {
  const image = 'A'.repeat(6 * 1024 * 1024 - JSON.stringify({ data: { image: '' } }).length)
  const { install } = await fixture({ view: async ({ request }) => ({ data: { image: request.extra ? `${image}A` : image } }) })
  const a = await install('tests.alpha', { interactive: true })
  const result = await a.request('mcp.view', { ...local, request: {} })
  expect(JSON.stringify(result).length).toBe(6 * 1024 * 1024)
  await expect(a.request('mcp.view', { ...local, request: { extra: true } })).rejects.toThrow('EXTENSION_INVALID_ARGUMENT')
})

it('invalidates replaced, disconnected and uninstalled views before dispatch', async () => {
  const { service, install, calls } = await fixture()
  const a = await install('tests.alpha')
  const next = await service.openView(a.input)
  await expect(a.request('mcp.stop')).rejects.toThrow('EXTENSION_VIEW_EXPIRED')
  const b = await install('tests.beta')
  await service.uninstall(b.view.extensionId)
  await expect(b.request('mcp.stop')).rejects.toThrow('EXTENSION_VIEW_EXPIRED')
  await service.detachDesktop()
  await expect(service.viewRequest(next.id, next.generation, next.token, 'mcp.getStatus', local)).rejects.toThrow('EXTENSION_VIEW_EXPIRED')
  expect(calls).toEqual([])
})

it.each(['mcp.getStatus', 'mcp.view'])('cancels a pending %s request on view close and discards late results', async (method) => {
  const started = Promise.withResolvers<AbortSignal | undefined>()
  const response = Promise.withResolvers<void>()
  async function delayed<T>(signal: AbortSignal | undefined, result: T) {
    started.resolve(signal)
    await response.promise
    return result
  }
  const { service, install } = await fixture({
    status: (_input, signal) => delayed(signal, ready),
    view: (_input, signal) => delayed(signal, { data: { message: 'late' } }),
  })
  const { view, request } = await install('tests.alpha', { interactive: true })
  const pending = request(method, method === 'mcp.view' ? { ...local, request: {} } : local)
  const signal = await started.promise
  service.closeView(view.id, view.generation, view.token)
  response.resolve()
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  expect(signal?.aborted).toBe(true)
})

it('refuses requests after the Core binding is released or the connection closes', async () => {
  const { install, unbind, peer, calls } = await fixture()
  const a = await install('tests.alpha', { interactive: true })
  unbind()
  await expect(a.request('mcp.view', { ...local, request: {} })).rejects.toThrow()
  await expect(a.request('mcp.stop')).rejects.toThrow()
  peer.close()
  await expect(a.request('mcp.getStatus')).rejects.toThrow()
  expect(calls).toEqual([])
})
