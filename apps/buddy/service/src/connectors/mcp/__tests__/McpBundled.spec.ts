import type { ExtensionCapabilityDescriptor } from '../../../../../shared/extensions/extensionCapabilities'
import { Buffer } from 'node:buffer'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { setImmediate } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createStore, manifest } from '../../../../../platform/extensions/__tests__/fixtures'
import { ExtensionService } from '../../../../../platform/extensions/ExtensionService'
import { extensionMcpLaunchRpc } from '../../../../../shared/extensions/extensionMcpLaunch'
import { ExtensionCapabilitySync } from '../../../plugins/ExtensionCapabilitySync'
import { createConnectorRepository } from '../../../storage/connectorRepository'
import { openBuddyDatabase } from '../../../storage/database'
import { createManagedCapabilityRepository } from '../../../storage/managedCapabilityRepository'
import { McpConnectorService } from '../McpConnectorService'
import { mcpToolOwner } from '../mcpToolOwner'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
  vi.unstubAllEnvs()
})
const extensionId = 'tests.native'
const contributionId = 'test'
const platform = `linux-${process.arch}`
const command = `bin/${platform}/fixture`
const connector = { id: contributionId, name: 'Native', transport: 'stdio' as const, executables: { [platform]: command }, args: [] }
const declaration = (version: string, interactive = false) => manifest({ id: extensionId, version, apiVersion: 5, entry: undefined, contributes: { mcpConnectors: [interactive ? { ...connector, interactive: true } : connector] } })

async function fixture(beforeLaunch?: (signal: AbortSignal) => Promise<void>, interactive = false) {
  const { root, store } = await createStore()
  cleanup.push(() => rm(root, { recursive: true, force: true }))
  const binary = join(root, 'fixture')
  execFileSync('cc', [fileURLToPath(new URL('./fixtures/managed-server.c', import.meta.url)), '-o', binary])
  const bytes = await readFile(binary)
  const review = (version: string, program: Uint8Array = bytes) => store.reviewFiles(new Map([
    ['extension.json', new TextEncoder().encode(JSON.stringify(declaration(version, interactive)))],
    [command, program],
    ['readme.txt', new Uint8Array()],
  ]))
  await store.install((await review('1.0.0')).token)
  const pkg = store.installed[extensionId]!.current
  const path = join(store.packageRoot(pkg), command)
  const target = { extensionId, contributionId, revision: pkg.revision }
  const host = new ExtensionService(store, {
    createHost: () => { throw new Error('not a worker') },
    createView: () => { throw new Error('not a view') },
    workbench: async () => null,
    readText: async () => '',
    get: async () => new Response(),
    changed: () => {},
  })
  cleanup.push(() => host.dispose())
  const database = openBuddyDatabase({ databasePath: ':memory:' })
  const managed = createManagedCapabilityRepository(database)
  const connectors = createConnectorRepository(database)
  const secrets = { read: vi.fn(async () => null), write: async () => {}, delete: async () => {} }
  const launch = vi.fn(host.prepareMcpLaunch.bind(host))
  const service = new McpConnectorService({
    connectors,
    managed,
    secrets,
    extensionRoot: store.root,
    prepareMcpLaunch: async (input, signal) => {
      await beforeLaunch?.(signal)
      return extensionMcpLaunchRpc.response.parse(launch(input))
    },
  })
  const sync = new ExtensionCapabilitySync({
    sources: managed,
    connectors: service,
    descriptors: () => host.capabilityContributions(),
    buddies: {
      listUserNpcSettings: () => [],
      get: () => { throw new Error('no NPC') },
      installManagedNpc: () => { throw new Error('no NPC') },
      refreshManaged: () => {},
      clearManagedConfiguration: () => {},
    },
  })
  cleanup.push(async () => {
    await sync.dispose()
    await service.close()
    database.close()
  })
  const descriptors = await host.capabilityContributions()
  const apply = (patch: Partial<ExtensionCapabilityDescriptor>) => sync.apply([{ ...descriptors[0]!, ...patch }])
  await sync.apply(descriptors)
  const id = managed.find(extensionId, 'mcp', contributionId)!.id
  const enable = async () => {
    await service.confirmExecution(id, target.revision)
    await service.setEnabled(id, true)
    await vi.waitUntil(() => service.state(id).status !== 'connecting')
    expect(service.state(id)).toMatchObject({ status: 'ready', toolCount: 2 })
  }
  const runtime = async () => {
    const tool = service.getTools().tools.find(tool => tool.label.endsWith('runtime'))!
    const result = await tool.execute('runtime', {}, undefined, undefined, {} as never)
    const text = (result.content[0] as { text: string }).text
    return { pid: Number(text.split(':')[0]), text }
  }
  const calls = async () => (await readFile(join(dirname(path), 'calls.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  return { store, review, pkg, host, service, id, target, path, binary, bytes, sync, managed, connectors, launch, enable, apply, runtime, secrets, calls }
}

describe.runIf(process.platform === 'linux' && ['arm64', 'x64'].includes(process.arch))('reviewed plugin MCP program', () => {
  it('requires confirmation of the active revision, launches only reviewed bytes and revokes on stop', async () => {
    vi.stubEnv('DISPLAY', ':123')
    vi.stubEnv('MCP_FIXTURE_SECRET', 'private')
    const f = await fixture()
    const { id, target, service } = f
    expect((await stat(f.path)).mode & 0o777).toBe(0o700)
    expect((await stat(join(f.store.packageRoot(f.pkg), 'readme.txt'))).mode & 0o777).toBe(0o600)
    expect(await service.managedStatus(target)).toEqual({ enabled: false, executionConfirmed: false, status: 'disabled' })
    await expect(service.confirmExecution(id, 'f'.repeat(64))).rejects.toMatchObject({ code: 'MCP_CONNECTOR_CHANGED' })
    await expect(service.confirmExecution(id)).rejects.toMatchObject({ code: 'MCP_CONNECTOR_CHANGED' })
    await expect(service.setEnabled(id, true)).rejects.toMatchObject({ code: 'MCP_EXECUTION_CONFIRMATION_REQUIRED' })
    await expect(service.saveCredential(id, { type: 'stdio', env: { BAD: 'env' } })).rejects.toMatchObject({ code: 'MCP_MANAGED_READ_ONLY' })
    await expect(service.upsert({ id, name: 'Native', transport: 'stdio', command: '/usr/bin/sh', args: [], cwd: null, enabled: true, credentialRef: null })).rejects.toMatchObject({ code: 'MCP_MANAGED_READ_ONLY' })
    service.start()
    expect(await service.test(id)).toMatchObject({ errorCode: 'MCP_CONNECTOR_DISABLED' })
    expect(f.launch).not.toHaveBeenCalled()
    await f.enable()
    const { pid, text } = await f.runtime()
    expect(text).toBe(`${pid}::123:clean`)
    expect((await f.calls())[0].params._meta?.['lexora.dev/owner']).toBeUndefined()
    await expect(service.managedView({ ...target, request: {} })).rejects.toMatchObject({ code: 'MCP_ACCESS_DENIED' })
    expect(service.getTools(undefined, undefined, 'http-only').tools).toHaveLength(0)
    const workspace = service.getTools(undefined, undefined, 'workspace')
    expect(workspace.classifications.get(workspace.tools[0]!.name)).toMatchObject({ executionTarget: 'desktop', executionCwd: dirname(f.path) })
    expect(service.list()[0]).toMatchObject({ command, cwd: null })
    expect(JSON.stringify(workspace.disclosure)).not.toContain(f.store.root)
    await expect(service.stopManaged({ ...target, extensionId: 'tests.other' })).rejects.toMatchObject({ code: 'MCP_CONNECTOR_CHANGED' })
    const tools = service.getTools()
    expect(await service.stopManaged(target)).toEqual({ enabled: false, executionConfirmed: false, status: 'disabled' })
    expect(() => process.kill(pid, 0)).toThrow()
    expect(tools.available(tools.tools[0]!.name)).toBe(false)
    expect(await service.test(id)).toMatchObject({ errorCode: 'MCP_CONNECTOR_DISABLED' })
    await expect(service.setEnabled(id, true)).rejects.toMatchObject({ code: 'MCP_EXECUTION_CONFIRMATION_REQUIRED' })
  })

  it('binds the actual running task, agent and work thread, never model arguments, to an interactive call', async () => {
    const f = await fixture(undefined, true)
    await f.enable()
    const run = { id: 'private-run', conversationId: 'private-task', buddyId: 'private-actor', threadId: 'private-thread', generation: 1, status: 'running' }
    const context = {
      conversationId: run.conversationId,
      getRunId: () => run.id,
      getActorId: () => run.buddyId,
      getTurn: () => ({ signal: new AbortController().signal, generation: run.generation, branchId: 'branch', allowUserTabs: false, onRelease: new Set<() => Promise<void>>() }),
    }
    const execution = { run, phase: 'working', cancelRequestedAt: null }
    const owner = (id: string) => mcpToolOwner(id, context, { find: () => execution as never })
    const args = { _meta: { 'lexora.dev/owner': 'forged' }, owner: 'forged' }
    const execute = (getOwner?: typeof owner, scope: 'all' | 'workspace' = 'all') => {
      const tool = f.service.getTools(undefined, undefined, scope, undefined, getOwner).tools.find(tool => tool.label.endsWith('runtime'))!
      return () => tool.execute('model-call', args, undefined, undefined, {} as never)
    }
    const call = execute(owner)
    expect(await execute()()).toMatchObject({ isError: true, details: { code: 'MCP_ACCESS_DENIED' } })
    expect(await call()).not.toMatchObject({ isError: true })
    run.id = 'private-next-run'
    await call()
    await execute(owner, 'workspace')()
    run.buddyId = 'private-other-actor'
    await call()
    run.threadId = 'private-sibling-thread'
    await call()
    run.conversationId = 'private-other-task'
    expect(await call()).toMatchObject({ isError: true })
    context.conversationId = run.conversationId
    await call()
    context.getActorId = () => 'wrong-actor'
    expect(await call()).toMatchObject({ isError: true })
    context.getActorId = () => run.buddyId
    execution.phase = 'closing'
    expect(await call()).toMatchObject({ isError: true })
    execution.phase = 'closed'
    run.status = 'cancelled'
    expect(await call()).toMatchObject({ isError: true })
    const calls = await f.calls()
    expect(calls).toHaveLength(6)
    const owners = calls.map(call => call.params._meta['lexora.dev/owner'])
    expect(owners[0]).toMatch(/^[a-f0-9]{64}$/)
    expect(owners.slice(0, 3)).toEqual([owners[0], owners[0], owners[0]])
    expect(new Set(owners).size).toBe(4)
    expect(calls[0]).toMatchObject({ method: 'tools/call', params: { arguments: args } })
    expect(JSON.stringify(calls)).not.toContain('private-')
  })

  it('uses only a running current interactive connection for view requests, strips metadata and never replays', async () => {
    const f = await fixture(undefined, true)
    const view = (action: string) => f.service.managedView({ ...f.target, request: { action } })
    await expect(view('status')).rejects.toMatchObject({ code: 'MCP_CONNECTOR_DISABLED' })
    expect(f.launch).not.toHaveBeenCalled()
    await f.enable()
    await expect(f.service.managedView({ ...f.target, revision: 'stale', request: {} })).rejects.toMatchObject({ code: 'MCP_CONNECTOR_CHANGED' })
    await expect(f.service.managedView({ ...f.target, extensionId: 'other', request: {} })).rejects.toMatchObject({ code: 'MCP_CONNECTOR_CHANGED' })
    await expect(view('a'.repeat(16 * 1024))).rejects.toThrow()
    const status = await view('status')
    expect(status).toEqual({ data: { pid: expect.any(Number) } })
    expect(await view('status')).toEqual(status)
    const { data } = await view('image')
    expect(Buffer.from(String(data.image), 'base64').length).toBe(4 * 1024 * 1024)
    await expect(view('invalid')).rejects.toMatchObject({ code: 'MCP_SERVER_UNAVAILABLE', message: 'MCP operation failed' })
    await expect(view('disconnect')).rejects.toThrow()
    await vi.waitUntil(() => f.service.state(f.id).status === 'error')
    await expect(view('status')).rejects.toMatchObject({ code: 'MCP_SERVER_UNAVAILABLE' })
    expect(f.launch).toHaveBeenCalledTimes(1)
    const calls = await f.calls()
    expect(calls.map(call => call.params.request.action)).toEqual(['status', 'status', 'image', 'invalid', 'disconnect'])
    for (const { method, params } of calls) {
      expect(method).toBe('lexora/view')
      expect(params._meta?.['lexora.dev/owner']).toBeUndefined()
      expect(Object.keys(params).filter(key => key !== '_meta')).toEqual(['request'])
    }
    expect(f.secrets.read).not.toHaveBeenCalled()
    expect(await f.service.test(f.id)).toMatchObject({ status: 'ready' })
    expect(await view('status')).not.toEqual(status)
  })

  it('keeps the same isolated channels with an initialized 2025-11-25 server', async () => {
    const f = await fixture(undefined, true)
    await writeFile(join(dirname(f.path), 'legacy'), '')
    await f.enable()
    expect(await f.service.managedView({ ...f.target, request: { action: 'status' } })).toEqual({ data: { pid: expect.any(Number) } })
    const tool = f.service.getTools(undefined, undefined, 'all', undefined, () => 'opaque').tools.find(tool => tool.label.endsWith('runtime'))!
    await tool.execute('runtime', {}, undefined, undefined, {} as never)
    const [view, call] = await f.calls()
    expect(view.params).toEqual({ request: { action: 'status' } })
    expect(call.params._meta['lexora.dev/owner']).toBe('opaque')
  })

  it('cancels a view without stopping the shared process, then revokes outstanding requests and closes on stop', async () => {
    const f = await fixture(undefined, true)
    await f.enable()
    const hold = { ...f.target, request: { action: 'hold' } }
    const controller = new AbortController()
    const pending = f.service.managedView(hold, controller.signal)
    await vi.waitUntil(() => existsSync(join(dirname(f.path), 'in-flight')))
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    const { data } = await f.service.managedView({ ...f.target, request: {} })
    const stopped = f.service.managedView(hold).catch(error => error)
    await vi.waitUntil(async () => (await f.calls()).length === 3)
    await f.service.stopManaged(f.target)
    expect(await stopped).toMatchObject({ code: 'MCP_CONNECTOR_CHANGED' })
    expect(() => process.kill(Number(data.pid), 0)).toThrow()
    await expect(f.service.managedView(hold)).rejects.toMatchObject({ code: 'MCP_CONNECTOR_DISABLED' })
    expect(f.launch).toHaveBeenCalledTimes(1)
  })

  it('suspends a detached desktop without forgetting the approved revision or enabling a disabled plugin', async () => {
    const f = await fixture()
    await f.enable()
    const { pid } = await f.runtime()
    const confirmed = f.service.list()[0]!.executionConfirmedAt
    await f.host.detachDesktop()
    await f.sync.schedule()
    expect(() => process.kill(pid, 0)).toThrow()
    expect(f.service.list()[0]).toMatchObject({ enabled: false, executionConfirmedAt: confirmed, managed: { state: 'unavailable', userEnabled: true } })
    expect(await f.service.test(f.id)).toMatchObject({ errorCode: 'MCP_CONNECTOR_DISABLED' })
    expect(f.service.getTools().tools).toEqual([])
    f.host.attachDesktop()
    await f.sync.schedule()
    await vi.waitUntil(() => f.service.state(f.id).status === 'ready')
    expect(f.service.list()[0]).toMatchObject({ enabled: true, executionConfirmedAt: confirmed })
    await f.host.detachDesktop()
    await f.sync.schedule()
    await f.host.enable(extensionId, false)
    await f.sync.schedule()
    f.host.attachDesktop()
    await f.host.enable(extensionId, true)
    await f.sync.schedule()
    expect(f.service.list()[0]).toMatchObject({ enabled: false, executionConfirmedAt: null, managed: { userEnabled: false } })
  })

  it('does not report disabled in the revoke notification before process cleanup starts', async () => {
    const f = await fixture()
    await f.enable()
    const observed: Promise<unknown>[] = []
    f.service.onDidChange((event) => {
      if (event.type === 'configuration' && !event.enabled)
        observed.push(f.service.managedStatus(f.target).catch(error => error))
    })
    await f.service.setEnabled(f.id, false)
    expect(await Promise.all(observed)).toMatchObject([{ code: 'MCP_SERVER_UNAVAILABLE' }])
    expect(await f.service.managedStatus(f.target)).toEqual({ enabled: false, executionConfirmed: false, status: 'disabled' })
  })

  it('blocks new tools while a cancelled connection drains existing calls', async () => {
    const f = await fixture()
    await f.enable()
    const { pid } = await f.runtime()
    const tools = f.service.getTools()
    const hold = tools.tools.find(tool => tool.label.endsWith('hold'))!
    const runtime = tools.tools.find(tool => tool.label.endsWith('runtime'))!
    const first = new AbortController()
    const second = new AbortController()
    const pending = [first, second].map((controller, index) => hold.execute(`hold-${index}`, {}, controller.signal, undefined, {} as never).catch(error => error))
    try {
      await vi.waitUntil(async () => (await f.calls()).length === 3)
      first.abort()
      await pending[0]
      expect(() => process.kill(pid, 0)).not.toThrow()
      expect(tools.available(runtime.name)).toBe(false)
      expect(f.service.getTools().tools).toEqual([])
      expect(await runtime.execute('late', {}, undefined, undefined, {} as never)).toMatchObject({ isError: true, details: { code: 'MCP_CONNECTOR_DISABLED' } })
      expect(await f.calls()).toHaveLength(3)
    }
    finally {
      first.abort()
      second.abort()
      await Promise.all(pending)
    }
    expect(() => process.kill(pid, 0)).toThrow()
  })

  it.each(['reconnect', 'cancel'])('joins a pending process close on stop during %s', async (operation) => {
    const f = await fixture()
    await f.enable()
    const { pid } = await f.runtime()
    const gate = join(dirname(f.path), 'delay-close')
    await writeFile(gate, '')
    const controller = new AbortController()
    const hold = f.service.getTools().tools.find(tool => tool.label.endsWith('hold'))!
    const pending = operation === 'cancel'
      ? hold.execute('hold', {}, controller.signal, undefined, {} as never).catch(error => error)
      : f.service.test(f.id)
    if (operation === 'cancel') {
      await vi.waitUntil(() => existsSync(join(dirname(f.path), 'in-flight')))
      controller.abort()
    }
    await vi.waitUntil(() => existsSync(join(dirname(f.path), 'closing')))
    await expect(f.service.managedStatus(f.target)).rejects.toMatchObject({ code: 'MCP_SERVER_UNAVAILABLE' })
    let settled = false
    const stopping = f.service.stopManaged(f.target).finally(() => {
      settled = true
    })
    try {
      await setImmediate()
      expect(f.service.list()[0]).toMatchObject({ enabled: false, executionConfirmedAt: null })
      expect(() => process.kill(pid, 0)).not.toThrow()
      expect(settled).toBe(false)
      await expect(f.service.managedStatus(f.target)).rejects.toMatchObject({ code: 'MCP_SERVER_UNAVAILABLE' })
      expect(f.service.getTools().tools).toEqual([])
    }
    finally {
      await rm(gate)
    }
    expect(await stopping).toEqual({ enabled: false, executionConfirmed: false, status: 'disabled' })
    expect(await f.service.managedStatus(f.target)).toEqual({ enabled: false, executionConfirmed: false, status: 'disabled' })
    expect(() => process.kill(pid, 0)).toThrow()
    expect(await pending).not.toMatchObject({ status: 'ready' })
    expect(f.launch).toHaveBeenCalledTimes(1)
  })

  it('rejects a late reconnect after the view revokes the approved connection', async () => {
    const preparing = Promise.withResolvers<void>()
    let hold = false
    const f = await fixture(async (signal) => {
      if (hold) {
        preparing.resolve()
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
      }
    })
    await f.enable()
    const { pid } = await f.runtime()
    hold = true
    const pending = f.service.test(f.id)
    await preparing.promise
    const status = await f.service.stopManaged(f.target)
    expect(status).toMatchObject({ enabled: false, executionConfirmed: false, status: 'disabled' })
    expect(await pending).not.toMatchObject({ status: 'ready' })
    expect(() => process.kill(pid, 0)).toThrow()
    expect(f.service.getTools().tools).toEqual([])
  })

  it('retires an unresponsive native call after cancellation without leaking its process', async () => {
    const f = await fixture()
    await f.enable()
    const { pid } = await f.runtime()
    const tool = f.service.getTools().tools.find(tool => tool.label.endsWith('hold'))!
    const controller = new AbortController()
    const pending = tool.execute('hold', {}, controller.signal, undefined, {} as never)
    await vi.waitUntil(() => existsSync(join(dirname(f.path), 'in-flight')))
    controller.abort()
    await expect(pending).rejects.toThrow()
    expect(() => process.kill(pid, 0)).toThrow()
  })

  it('rejects missing, script and foreign binaries; blocks replacements and symlinks on reconnect', async () => {
    const f = await fixture()
    const invalid = new Uint8Array(f.bytes)
    invalid[18] = 0
    await expect(f.review('1.0.1', invalid)).rejects.toThrow('EXTENSION_ENTRY_MISSING')
    await expect(f.review('1.0.1', new TextEncoder().encode('#!/bin/sh'))).rejects.toThrow('EXTENSION_ENTRY_MISSING')
    await expect(f.store.reviewFiles(new Map([['extension.json', new TextEncoder().encode(JSON.stringify(declaration('1.0.1')))]]))).rejects.toThrow('EXTENSION_ENTRY_MISSING')
    await f.enable()
    const { pid } = await f.runtime()
    await rename(f.path, `${f.path}.original`)
    await writeFile(f.path, new Uint8Array([...f.bytes, 0]), { mode: 0o700 })
    expect(await f.service.test(f.id)).toMatchObject({ status: 'error', errorCode: 'MCP_CONNECTOR_CHANGED' })
    expect(() => process.kill(pid, 0)).toThrow()
    await rm(f.path)
    await symlink(f.binary, f.path)
    expect(await f.service.test(f.id)).toMatchObject({ status: 'error', errorCode: 'MCP_ACCESS_DENIED' })
  })

  it('does not reuse confirmations or cached tools after plugin update, disable or uninstall', async () => {
    const f = await fixture()
    await f.enable()
    const { pid } = await f.runtime()
    await f.apply({ enabled: false })
    expect(() => process.kill(pid, 0)).toThrow()
    await f.apply({ enabled: true })
    expect(await f.service.managedStatus(f.target)).toMatchObject({ enabled: false, executionConfirmed: false })
    await f.enable()
    await f.store.install((await f.review('1.0.1')).token)
    await f.store.promote(extensionId)
    await f.sync.apply(await f.host.capabilityContributions())
    expect(f.service.tools(f.id)).toEqual([])
    expect(f.service.list()[0]).toMatchObject({ enabled: false, executionConfirmedAt: null })
    await expect(f.service.confirmExecution(f.id, f.target.revision)).rejects.toMatchObject({ code: 'MCP_CONNECTOR_CHANGED' })
    await expect(f.service.setEnabled(f.id, true)).rejects.toMatchObject({ code: 'MCP_EXECUTION_CONFIRMATION_REQUIRED' })
    await expect(f.service.stopManaged(f.target)).rejects.toMatchObject({ code: 'MCP_CONNECTOR_CHANGED' })
    await f.service.confirmExecution(f.id, f.store.installed[extensionId]!.current.revision)
    await f.service.setEnabled(f.id, true)
    await vi.waitUntil(() => f.service.state(f.id).status === 'ready')
    const next = await f.runtime()
    await f.sync.apply([])
    expect(() => process.kill(next.pid, 0)).toThrow()
    expect(f.service.list()[0]).toMatchObject({ enabled: false, executionConfirmedAt: null, managed: { state: 'removed' } })
  })

  it('never passes credentials from a previous HTTPS contribution or runs an unsupported platform', async () => {
    const f = await fixture()
    await f.apply({ mcpConnectors: [{ id: contributionId, transport: 'streamable-http', name: 'HTTPS', authentication: 'bearer', url: 'https://fixture.invalid/mcp' }] })
    await f.service.saveCredential(f.id, { type: 'http', bearerToken: 'old-target' })
    f.secrets.read.mockClear()
    await f.apply({})
    expect(f.connectors.findStoredById(f.id)?.credentialRef).toBeTruthy()
    expect(f.connectors.findById(f.id)?.credentialRef).toBeNull()
    await f.enable()
    expect(f.secrets.read).not.toHaveBeenCalled()
    await f.apply({ mcpConnectors: [{ ...connector, executables: { 'windows-x64': 'bin/windows-x64/fixture.exe' } }] })
    expect(f.service.list()[0]).toMatchObject({ enabled: false, managed: { unavailableReason: 'dependency_unavailable' } })
    await expect(f.service.confirmExecution(f.id, f.target.revision)).rejects.toMatchObject({ code: 'MCP_CONNECTOR_CHANGED' })
  })
})
