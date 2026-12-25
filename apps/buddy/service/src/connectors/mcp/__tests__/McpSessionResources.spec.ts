import type { ToolDefinition } from '../../../agent/contracts/session'
import type { SessionResourceChange } from '../../../agent/resources/SessionResourceReconciler'
import type { SkillEvent } from '../../../skills/skillEvents'
import type { McpToolScope } from '../McpConnectorService'
import type { McpConnectionEvent } from '../mcpEvents'
import { describe, expect, it, vi } from 'vitest'
import { Emitter, filterEvent } from '../../../../../shared/events/Emitter'
import { SessionResourceReconciler } from '../../../agent/resources/SessionResourceReconciler'
import { BuddySessionRegistry } from '../../../agent/sessions/BuddySessionRegistry'
import { createConnectorRepository } from '../../../storage/connectorRepository'
import { openBuddyDatabase } from '../../../storage/database'
import { McpClientSession } from '../McpClientSession'
import { McpConnectorService } from '../McpConnectorService'
import { createMcpCapability } from '../mcpExtension'
import { McpSessionResourceConsumer } from '../McpSessionResourceConsumer'
import { sessionMcpScope } from '../mcpToolScope'

const identity = { approvalPolicy: 'policy' as const, branchId: 'branch', canonicalRoot: '/workspace', conversationId: 'conversation', executionProfile: 'workspace_write' as const, grantRevision: 'grant', resourceRevision: 'resources', skillRevision: 'skills', scratchRoot: '/scratch', sessionMode: 'interactive' as const, spaceId: null }
const config = { id: 'fixture', name: 'Fixture', transport: 'streamable-http' as const, url: 'https://example.test/mcp', enabled: true, credentialRef: null }

const timestamp = '2026-01-01T00:00:00Z'
const stdio = { id: 'host', name: 'Host', transport: 'stdio' as const, command: 'fixture', args: [], cwd: null, url: null, enabled: true, credentialRef: null, executionConfirmedAt: timestamp, createdAt: timestamp, updatedAt: timestamp }
const catalog = [{ name: 'lookup', inputSchema: { type: 'object' as const } }]

interface InstalledSession {
  readonly tools: readonly ToolDefinition[]
  closed: boolean
  shutdown: () => Promise<void>
}

describe('mcpSessionResources', () => {
  it('prepares only HTTP, retains its approval and CodeMode policy, and never writes remote results to the host', async () => {
    const fixture = createFixture()
    const { service, repository } = fixture
    const signal = new AbortController().signal
    const written: string[] = []
    const writer = async (_bytes: Uint8Array, mimeType: string) => {
      written.push(mimeType)
      return { artifactId: 'host-artifact', path: '/host/results/audio' }
    }
    try {
      repository.upsert(stdio)
      repository.upsert({ ...config, command: null, args: null, cwd: null, executionConfirmedAt: null, createdAt: timestamp, updatedAt: timestamp, toolExposure: 'codemode' })
      await service.prepareForRun(signal, 'http-only')
      expect(service.state(stdio.id).updatedAt).toBeNull()
      expect(service.state(config.id).toolCount).toBe(1)
      await service.prepareForRun(signal)
      const local = service.getTools(signal, writer)
      const remote = service.getTools(signal, writer, 'http-only')
      expect(local.tools).toHaveLength(2)
      expect(remote.tools).toHaveLength(1)
      const tool = remote.tools[0]!
      const hostTool = local.tools.find(candidate => candidate.name !== tool.name)!
      expect(remote.available(hostTool.name)).toBe(false)
      expect([...remote.classifications.keys()]).toEqual([tool.name])
      expect(remote.disclosure).toMatchObject([{ source: { kind: 'mcp', id: config.id }, exposure: 'codemode', tools: [{ name: tool.name }] }])
      let codemode = false
      const capability = createMcpCapability(remote, () => codemode)
      const event = { type: 'tool_call' as const, toolCallId: 'lookup', toolName: tool.name, input: {} }
      expect(await capability.classify(event, signal)).toMatchObject({ blocked: true, reason: 'MCP_CONNECTOR_DISABLED' })
      codemode = true
      const approval = await capability.classify(event, signal)
      expect(approval).toMatchObject({ access: 'network', requireApproval: true, approval: { kind: 'mcp', reuse: { operation: [config.id, expect.any(Number), 'lookup'], source: [config.id, expect.any(Number)] } } })
      vi.spyOn(McpClientSession.prototype, 'callTool').mockResolvedValue({ content: [{ type: 'audio', data: 'YQ==', mimeType: 'audio/wav' }] })
      const result = await tool.execute('remote', {}, signal, undefined, {} as never)
      expect(result).toMatchObject({ isError: false, details: { artifactIds: [] }, structuredContent: { content: [{ type: 'audio' }] } })
      expect(JSON.stringify(result)).not.toContain('/host/')
      expect(written).toEqual([])
      expect(await hostTool.execute('local', {}, signal, undefined, {} as never)).toMatchObject({ details: { artifactIds: ['host-artifact'] } })
      expect(written).toEqual(['audio/wav'])
      await expect(tool.execute('cancelled', {}, AbortSignal.abort(), undefined, {} as never)).rejects.toMatchObject({ name: 'AbortError' })
      await service.setEnabled(config.id, false)
      expect(remote.available(tool.name)).toBe(false)
      expect(approval && 'validateBeforeExecution' in approval && await approval.validateBeforeExecution?.()).toMatchObject({ blocked: true, reason: 'MCP_CONNECTOR_DISABLED' })
      expect(await tool.execute('disabled', {}, signal, undefined, {} as never)).toMatchObject({ details: { code: 'MCP_CONNECTOR_DISABLED' } })
    }
    finally {
      await fixture.dispose()
    }
  })

  it('rebuilds a workspace subscription when stdio changes but leaves background HTTP sessions intact', async () => {
    const fixture = createFixture()
    const { repository, service, consumer, sessions, createSession } = fixture
    try {
      const scope = sessionMcpScope(true, 'interactive')
      const background = sessionMcpScope(true, 'automation_background')
      expect(sessionMcpScope(false, 'interactive')).toBe('all')
      repository.upsert(stdio)
      await service.upsert(config)
      await service.prepareForRun(new AbortController().signal, scope)
      const workspace = await sessions.getOrCreate(identity, null, () => createSession(scope))
      const automated = await sessions.getOrCreate({ ...identity, conversationId: 'automation' }, null, () => createSession(background))
      await consumer.whenIdle()
      expect(workspace.session.tools).toHaveLength(2)
      expect(workspace.resourceRevisions).toContainEqual({ source: 'connector', id: 'mcp:scope', revision: 'workspace' })
      expect(automated.session.tools).toHaveLength(1)
      await service.setEnabled(stdio.id, false)
      await consumer.whenIdle()
      expect(workspace.session.closed).toBe(true)
      expect(automated.session.closed).toBe(false)
      const next = await sessions.getOrCreate(identity, null, () => createSession(scope))
      expect(next.session.tools.map(tool => tool.name)).toEqual(automated.session.tools.map(tool => tool.name))
    }
    finally {
      await fixture.dispose()
    }
  })

  it('distinguishes no MCP dependency from an empty HTTP subscription when the first HTTP connector is enabled', async () => {
    const fixture = createFixture()
    const { service, sessions, consumer, repository, createSession } = fixture
    const signal = new AbortController().signal
    try {
      repository.upsert(stdio)
      await service.upsert({ ...config, enabled: false })
      await service.prepareForRun(signal)
      const unrelated = await sessions.getOrCreate({ ...identity, conversationId: 'unrelated' }, null, () => createSession('none'))
      const remote = await sessions.getOrCreate(identity, null, () => createSession('http-only'))
      const local = await sessions.getOrCreate({ ...identity, conversationId: 'local' }, null, createSession)
      await consumer.whenIdle()
      expect(remote.session.tools).toEqual([])
      expect(local.session.tools).toHaveLength(1)
      await service.setEnabled(stdio.id, false)
      await consumer.whenIdle()
      expect(local.session.closed).toBe(true)
      expect(remote.session.closed).toBe(false)
      expect(remote.resourceRevisions).toEqual(service.resourceRevisions('http-only'))
      await service.setEnabled(config.id, true)
      await service.prepareForRun(signal, 'http-only')
      await consumer.whenIdle()
      expect(remote.session.closed).toBe(true)
      const next = await sessions.getOrCreate(identity, null, () => createSession('http-only'))
      await consumer.resync()
      expect(next.session.tools).toHaveLength(1)
      expect(next.session.closed).toBe(false)
      expect(unrelated.session.closed).toBe(false)
    }
    finally {
      await fixture.dispose()
    }
  })

  it('refreshes only sessions subscribed to the transport of a changed tool catalog', async () => {
    const fixture = createFixture()
    const { service, sessions, consumer, repository, createSession, listTools } = fixture
    const localIdentity = { ...identity, conversationId: 'local' }
    try {
      repository.upsert(stdio)
      await service.upsert(config)
      await service.prepareForRun(new AbortController().signal)
      const remote = await sessions.getOrCreate(identity, null, () => createSession('http-only'))
      const local = await sessions.getOrCreate(localIdentity, null, createSession)
      const httpTool = remote.session.tools[0]!
      const hostTool = local.session.tools.find(tool => tool.name !== httpTool.name)!
      listTools.mockResolvedValueOnce([{ ...catalog[0]!, name: 'host_update' }])
      expect(await hostTool.execute('host', {}, undefined, undefined, {} as never)).toMatchObject({ details: { code: 'MCP_TOOL_CHANGED' } })
      await consumer.whenIdle()
      expect(local.session.closed).toBe(true)
      expect(remote.session.closed).toBe(false)
      const updatedLocal = await sessions.getOrCreate(localIdentity, null, createSession)
      listTools.mockResolvedValueOnce([{ ...catalog[0]!, name: 'http_update' }])
      expect(await httpTool.execute('http', {}, undefined, undefined, {} as never)).toMatchObject({ details: { code: 'MCP_TOOL_CHANGED' } })
      await consumer.whenIdle()
      expect(updatedLocal.session.closed).toBe(true)
      expect(remote.session.closed).toBe(true)
      const next = await sessions.getOrCreate(identity, null, () => createSession('http-only'))
      expect(next.session.tools.map(tool => tool.name)).toEqual([expect.stringContaining('http_update')])
    }
    finally {
      await fixture.dispose()
    }
  })

  it.each(['enable', 'exposure'] as const)('defers a connector %s update until run release and reports the versions actually installed by the next session', async (operation) => {
    const fixture = createFixture()
    const { service, sessions, consumer, applied } = fixture
    const gate = Promise.withResolvers<void>()
    let run: Promise<void> | undefined
    try {
      await service.upsert({ ...config, enabled: operation === 'exposure' })
      await service.prepareForRun(new AbortController().signal)
      const original = service.resourceRevisions()
      const first = await sessions.getOrCreate(identity, null, fixture.createSession)
      await consumer.whenIdle()
      run = sessions.withConversationRun(identity, 'run', undefined, () => gate.promise)
      await vi.waitFor(() => expect(sessions.getActiveRun(identity)?.runId).toBe('run'))
      if (operation === 'enable')
        await service.setEnabled('fixture', true)
      else
        await service.upsert({ ...config, toolExposure: 'codemode' })
      await service.prepareForRun(new AbortController().signal)
      await consumer.whenIdle()
      expect(sessions.snapshot()[0]?.invalidationPending).toBe(true)
      expect(first.session.closed).toBe(false)
      expect(applied).toEqual([expect.objectContaining({ capabilityRevisions: original })])
      gate.resolve()
      await run
      expect(first.session.closed).toBe(true)
      const installed = service.getTools().resourceRevisions!
      expect(installed).not.toEqual(original)
      await sessions.getOrCreate(identity, null, fixture.createSession)
      await consumer.whenIdle()
      expect(sessions.snapshot()[0]?.invalidationPending).toBe(false)
      expect(applied.at(-1)).toMatchObject({ type: 'applied', capabilityRevisions: installed })
      expect(installed).toEqual([{ source: 'connector', id: 'mcp:scope', revision: 'all' }, expect.objectContaining({ source: 'connector', id: 'fixture' })])
    }
    finally {
      gate.resolve()
      await run
      await fixture.dispose()
    }
  })

  it('rejects an in-flight binding across a connection test and calls the unchanged tool in the next run of the same session identity', async () => {
    const fixture = createFixture()
    const { service, sessions, consumer } = fixture
    const remoteCall = vi.spyOn(McpClientSession.prototype, 'callTool').mockResolvedValue({ content: [{ type: 'text', text: 'lookup result' }] })
    try {
      await service.upsert(config)
      await service.prepareForRun(new AbortController().signal)
      const changes: McpConnectionEvent[] = []
      service.onDidChangeConnection(event => changes.push(event))
      const first = await sessions.withConversationRun(identity, 'first', undefined, async () => {
        const binding = await sessions.getOrCreate(identity, '/session', fixture.createSession)
        const refreshEntered = Promise.withResolvers<void>()
        const refreshReleased = Promise.withResolvers<typeof catalog>()
        fixture.listTools.mockImplementationOnce(() => {
          refreshEntered.resolve()
          return refreshReleased.promise
        })
        const stale = binding.session.tools[0]!.execute('stale', {}, undefined, undefined, {} as never)
        await refreshEntered.promise
        const retest = service.test(config.id)
        try {
          await vi.waitFor(() => expect(changes.some(event => event.type === 'generation')).toBe(true))
        }
        finally {
          refreshReleased.resolve(catalog)
        }
        expect(await retest).toMatchObject({ status: 'ready', toolCount: 1 })
        expect(await stale).toMatchObject({ isError: true, details: { code: 'MCP_CONNECTOR_DISABLED' } })
        expect(remoteCall).not.toHaveBeenCalled()
        expect(changes.filter(event => event.type === 'catalog')).toEqual([])
        await consumer.whenIdle()
        expect(sessions.snapshot()[0]?.invalidationPending).toBe(true)
        expect(binding.session.closed).toBe(false)
        return binding
      })
      expect(first.session.closed).toBe(true)
      await sessions.withConversationRun(identity, 'next', undefined, async () => {
        const next = await sessions.getOrCreate(identity, '/session', fixture.createSession)
        expect(next.resourceRevisions).not.toEqual(first.resourceRevisions)
        expect(next.session.tools[0]!.name).toBe(first.session.tools[0]!.name)
        const result = await next.session.tools[0]!.execute('next', {}, undefined, undefined, {} as never)
        expect(result).toMatchObject({ isError: false, content: [{ type: 'text', text: 'lookup result' }] })
      })
    }
    finally {
      await fixture.dispose()
    }
  })

  it.each(['target change', 'failed reset', 'failed configuration write'] as const)('rebuilds a session prepared with a paused catalog after %s once its run is released', async (operation) => {
    const fixture = createFixture()
    const { service, sessions, consumer } = fixture
    const closeEntered = Promise.withResolvers<void>()
    const closeReleased = Promise.withResolvers<void>()
    const runEntered = Promise.withResolvers<void>()
    const runReleased = Promise.withResolvers<void>()
    const warmed = Promise.withResolvers<void>()
    let mutation: Promise<unknown> | undefined
    let run: Promise<void> | undefined
    try {
      await service.upsert(config)
      await service.prepareForRun(new AbortController().signal)
      expect(service.getTools().tools).toHaveLength(1)
      const changes: McpConnectionEvent[] = []
      service.onDidChangeConnection((event) => {
        changes.push(event)
        if (event.type === 'state' && event.snapshot.status === 'ready')
          warmed.resolve()
      })
      fixture.close.mockImplementationOnce(async () => {
        closeEntered.resolve()
        await closeReleased.promise
        if (operation === 'failed reset')
          throw new Error('connection cleanup failed')
      })
      if (operation === 'failed configuration write') {
        vi.spyOn(fixture.repository, 'upsert').mockImplementationOnce(() => {
          throw new Error('configuration write failed')
        })
      }
      const result = service.upsert({ ...config, url: 'https://changed.example.test/mcp' }).then(
        () => ({ status: 'fulfilled' as const }),
        error => ({ status: 'rejected' as const, error }),
      )
      mutation = result
      await closeEntered.promise
      await service.prepareForRun(new AbortController().signal)
      const first = await sessions.getOrCreate(identity, null, fixture.createSession)
      await consumer.whenIdle()
      expect(first.session.tools).toEqual([])
      expect(sessions.snapshot()[0]).toMatchObject({ resourceRevisions: [{ source: 'connector', id: 'mcp:scope', revision: 'all' }], invalidationPending: false })
      run = sessions.withConversationRun(identity, 'run', undefined, () => {
        runEntered.resolve()
        return runReleased.promise
      })
      await runEntered.promise
      closeReleased.resolve()
      expect(await result).toMatchObject({ status: operation === 'target change' ? 'fulfilled' : 'rejected' })
      await warmed.promise
      await consumer.whenIdle()
      expect(fixture.repository.findById('fixture')?.url).toBe(operation === 'target change' ? 'https://changed.example.test/mcp' : config.url)
      expect(changes.filter(event => event.type === 'catalog')).toMatchObject(operation === 'target change' ? [{ tools: [] }, { tools: [{ name: 'lookup' }] }] : [])
      expect(service.getTools().tools).toHaveLength(1)
      expect(sessions.snapshot()[0]?.invalidationPending).toBe(true)
      expect(sessions.getActiveRun(identity)?.runId).toBe('run')
      expect(first.session.closed).toBe(false)
      runReleased.resolve()
      await run
      expect(first.session.closed).toBe(true)
      const next = await sessions.getOrCreate(identity, '/session', fixture.createSession)
      await consumer.whenIdle()
      expect(next).not.toBe(first)
      expect(next.session.tools.map(tool => tool.name)).toEqual(service.getTools().tools.map(tool => tool.name))
      expect(sessions.snapshot()[0]).toMatchObject({ resourceRevisions: service.resourceRevisions(), invalidationPending: false })
    }
    finally {
      closeReleased.resolve()
      runReleased.resolve()
      await mutation
      await run
      await fixture.dispose()
    }
  })
})

function createFixture() {
  const database = openBuddyDatabase({ databasePath: ':memory:' })
  const repository = createConnectorRepository(database)
  const service = new McpConnectorService({ connectors: repository, secrets: { read: async () => null, write: async () => {}, delete: async () => {} } })
  const listTools = vi.spyOn(McpClientSession.prototype, 'listTools').mockResolvedValue(catalog)
  const close = vi.spyOn(McpClientSession.prototype, 'close').mockResolvedValue()
  const source = new Emitter<SkillEvent>(() => {})
  const resolution = { revision: 'skills', skills: [], references: [], paths: [], readRoots: [], diagnostics: [] }
  const sessions = new BuddySessionRegistry<InstalledSession>()
  const resources = new SessionResourceReconciler({ sessions, skills: { quiesce: async () => {}, onDidCommitInstallation: filterEvent(source.event, (event): event is Extract<SkillEvent, { type: 'installation' }> => event.type === 'installation'), onDidChangeResources: filterEvent(source.event, (event): event is Extract<SkillEvent, { type: 'resources' }> => event.type === 'resources'), loadForSpace: async () => resolution, resourceSnapshots: () => [{ spaceId: null, resolution }] } })
  const consumer = new McpSessionResourceConsumer({ service, sessions, resources })
  const applied: SessionResourceChange[] = []
  resources.onDidChange((event) => {
    if (event.type === 'applied')
      applied.push(event)
  })
  return {
    repository,
    service,
    sessions,
    consumer,
    applied,
    listTools,
    close,
    createSession: async (scope: McpToolScope | 'none' = 'all') => {
      const tools = scope === 'none'
        ? { tools: [], resourceRevisions: [{ source: 'plugin' as const, id: 'unrelated', revision: '1' }] }
        : service.getTools(undefined, undefined, scope)
      const session: InstalledSession = { tools: tools.tools, closed: false, shutdown: async () => {
        session.closed = true
      } }
      return { piSessionFile: '/session', resourceRevisions: tools.resourceRevisions, session }
    },
    dispose: async () => {
      await consumer.dispose()
      await resources.dispose()
      await sessions.dispose()
      await service.close()
      source.dispose()
      database.close()
      vi.restoreAllMocks()
    },
  }
}
