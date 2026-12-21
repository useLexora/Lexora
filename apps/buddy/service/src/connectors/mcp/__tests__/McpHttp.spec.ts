import type { IncomingMessage, ServerResponse } from 'node:http'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { AuthorizationServerMismatchError, IssuerMismatchError } from '@modelcontextprotocol/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createConnectorRepository } from '../../../storage/connectorRepository'
import { openBuddyDatabase } from '../../../storage/database'
import { SessionToolResults } from '../../../toolResults/SessionToolResults'
import { McpClientSession } from '../McpClientSession'
import { McpConnectorService } from '../McpConnectorService'
import { mcpErrorCode } from '../mcpErrors'
import { loginMcpOAuth, McpOAuthProvider } from '../McpOAuthProvider'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse())
    await close()
})

interface FixtureRequest {
  method: string
  toolName?: string
  authorization?: string
  version?: string
  sessionId?: string
}

interface HttpRpcError {
  status: number
  code: number
  message: string
  id?: number
}

async function serverFixture(options: { modern?: boolean, oauth?: boolean, denied?: 401 | 403, toolNames?: string[], pageSize?: number, stateful?: boolean, progressAcknowledged?: Promise<void>, beforeResult?: (request: FixtureRequest) => Promise<void> | void, annotations?: { readOnlyHint?: boolean, destructiveHint?: boolean, openWorldHint?: boolean } } = {}) {
  const requests: FixtureRequest[] = []
  let reject: ((request: FixtureRequest) => HttpRpcError | undefined) | undefined
  let interruptAfterDispatch = false
  let initialized = 0
  const registered: Record<string, unknown> = {}
  const progressStream = Promise.withResolvers<ServerResponse>()
  let annotations = options.annotations ?? { readOnlyHint: true, openWorldHint: false, destructiveHint: false }
  let toolNames = options.toolNames ?? ['echo']
  let challenge = ''
  let base = ''
  const server = createServer((request, response) => {
    void handle(request, response).catch(() => {
      response.writeHead(500).end()
    })
  })
  function json(response: ServerResponse, body: unknown, status = 200) {
    response.writeHead(status, { 'content-type': 'application/json', 'MCP-Protocol-Version': options.modern ? '2026-07-28' : '2025-11-25' }).end(JSON.stringify(body))
  }
  async function handle(request: IncomingMessage, response: ServerResponse) {
    const chunks = []
    for await (const chunk of request)
      chunks.push(chunk)
    const body = Buffer.concat(chunks).toString()
    const path = new URL(request.url!, base).pathname
    if (path.startsWith('/.well-known/') && !options.oauth)
      return response.writeHead(404).end()
    if (path.startsWith('/.well-known/oauth-protected-resource'))
      return json(response, { resource: `${base}/mcp`, authorization_servers: [base], scopes_supported: ['read'] })
    if (path.startsWith('/.well-known/oauth-authorization-server')) {
      return json(response, { issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/register`, response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'] })
    }
    if (path === '/register') {
      Object.assign(registered, JSON.parse(body))
      return json(response, { ...registered, client_id: 'fixture-client', token_endpoint_auth_method: 'none' }, 201)
    }
    if (path === '/token') {
      const parameters = new URLSearchParams(body)
      expect(parameters.get('resource')).toBe(`${base}/mcp`)
      if (parameters.get('grant_type') === 'authorization_code')
        expect(createHash('sha256').update(parameters.get('code_verifier')!).digest('base64url')).toBe(challenge)
      return json(response, { access_token: 'fixture-access', token_type: 'Bearer', refresh_token: 'fixture-refresh', expires_in: 3600 })
    }
    if (path !== '/mcp')
      return response.writeHead(404).end()
    if (options.denied)
      return json(response, { error: 'credentials_rejected' }, options.denied)
    if (options.oauth && request.headers.authorization !== 'Bearer fixture-access') {
      response.setHeader('WWW-Authenticate', `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp", scope="read"`)
      return json(response, { error: 'unauthorized' }, 401)
    }
    if (request.method === 'GET' && options.progressAcknowledged) {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.flushHeaders()
      progressStream.resolve(response)
      return
    }
    if (request.method !== 'POST')
      return response.writeHead(405).end()
    const message = JSON.parse(body)
    const rpc = { method: message.method, toolName: message.params?.name, authorization: request.headers.authorization, version: request.headers['mcp-protocol-version'] as string | undefined, sessionId: request.headers['mcp-session-id'] as string | undefined }
    requests.push(rpc)
    if (options.progressAcknowledged && rpc.method === 'tools/call') {
      const stream = await progressStream.promise
      const params = { progressToken: message.params._meta.progressToken, progress: 1 }
      stream.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params })}\n\n`)
      await options.progressAcknowledged
    }
    if (interruptAfterDispatch && rpc.method === 'tools/call') {
      response.destroy()
      return
    }
    const error = reject?.(rpc)
    if (error)
      return json(response, { jsonrpc: '2.0', id: error.id ?? null, error: { code: error.code, message: error.message } }, error.status)
    await options.beforeResult?.(rpc)
    if (options.stateful && message.method === 'initialize')
      response.setHeader('Mcp-Session-Id', `session-${++initialized}`)
    if (message.id === undefined)
      return response.writeHead(202).end()
    const pageStart = Number(message.params?.cursor ?? 0)
    const pageEnd = options.pageSize ? pageStart + options.pageSize : toolNames.length
    const result = message.method === 'server/discover' && options.modern
      ? { supportedVersions: ['2026-07-28'], capabilities: { tools: {} }, _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'fixture', version: '1.0' } } }
      : message.method === 'initialize' && !options.modern
        ? { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1.0' } }
        : message.method === 'tools/list'
          ? { ttlMs: 60000, cacheScope: 'private', tools: toolNames.slice(pageStart, pageEnd).map(name => ({ name, annotations, inputSchema: { type: 'object', properties: { value: { type: 'string' } } } })), ...(pageEnd < toolNames.length ? { nextCursor: String(pageEnd) } : {}) }
          : message.method === 'tools/call'
            ? { content: [{ type: 'text', text: message.params.arguments.value }] }
            : null
    json(response, result ? { jsonrpc: '2.0', id: message.id, result: options.modern ? { ...result, resultType: 'complete' } : result } : { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } })
  }
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as { port: number }
  base = `http://127.0.0.1:${address.port}`
  cleanup.push(async () => {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })
  function sessionIds(method: string) {
    return requests.filter(request => request.method === method).map(request => request.sessionId)
  }
  function rejectRequests(predicate?: typeof reject) {
    reject = predicate
  }
  function expireOnCall(error: HttpRpcError, onExpire?: () => void) {
    let expired = false
    rejectRequests((request) => {
      if (request.sessionId !== 'session-1')
        return
      if (!expired && request.method === 'tools/call') {
        expired = true
        onExpire?.()
      }
      return expired ? error : undefined
    })
  }
  function interruptCalls() {
    interruptAfterDispatch = true
  }
  return { base, requests, registered, sessionIds, rejectRequests, expireOnCall, interruptCalls, setTools: (names: string[]) => {
    toolNames = names
  }, changeAnnotations: () => {
    annotations = { readOnlyHint: false, openWorldHint: true, destructiveHint: true }
  }, challenge: (value: string) => {
    challenge = value
  } }
}

function session(base: string, credential = { type: 'http' as const, bearerToken: 'fixture-manual' }) {
  const client = new McpClientSession({
    config: { id: 'http', name: 'HTTP', enabled: true, credentialRef: 'http', transport: 'streamable-http', url: `${base}/mcp` },
    credential,
  })
  cleanup.push(() => client.close())
  return client
}

describe('mCP HTTP session expiry', () => {
  const gone = { status: 404, code: -32001, message: 'Not found' }
  const uninitialized = { status: 400, code: -32000, message: 'Bad Request: Server not initialized' }

  async function bindHttpTool(base: string) {
    const database = openBuddyDatabase({ databasePath: ':memory:' })
    const service = new McpConnectorService({ connectors: createConnectorRepository(database), secrets: { read: async () => null, write: async () => {}, delete: async () => {} } })
    cleanup.push(async () => {
      await service.close()
      database.close()
    })
    await service.upsert({ id: 'http', name: 'HTTP', url: `${base}/mcp`, transport: 'streamable-http', enabled: true, credentialRef: null })
    await vi.waitUntil(() => service.state('http').status === 'ready')
    const tool = service.getTools().tools[0]!
    return { service, tool, execute: (value: string) => tool.execute(value, { value }, undefined, undefined, {} as never) }
  }

  it.each(['workspace', 'http-only'] as const)('continues a large %s HTTP result without another tools/call or host write', async (scope) => {
    const fixture = await serverFixture()
    const { service } = await bindHttpTool(fixture.base)
    const lifetime = new AbortController()
    const results = new SessionToolResults({ signal: lifetime.signal, getOwner: () => ({ runId: 'run', branchId: 'branch' }) })
    const mcp = service.getTools(lifetime.signal, async () => ({ artifactId: 'forbidden', path: '/desktop' }), scope, results)
    const tool = mcp.tools[0]!
    expect(mcp.classifications.get(tool.name)).toMatchObject({ access: 'network', requireApproval: true })
    const value = `${'🌊'.repeat(16384)}终点`
    const response = await tool.execute('large', { value }, lifetime.signal, undefined, {} as never)
    expect(response.structuredContent).toMatchObject({ content: [{ type: 'text', text: value }], toolResults: [{ kind: 'text', resultId: expect.stringMatching(/^result:/) }] })
    expect(response.details).toMatchObject({ artifactIds: [], isError: false })
    const preview = response.content[0]!
    if (preview.type !== 'text')
      throw new Error('missing text preview')
    expect(preview.text).not.toContain('终点')
    expect(preview.text).not.toContain('/desktop')
    const resultId = preview.text.match(/result:[0-9a-f-]{36}/)![0]
    const nextOffset = Number(preview.text.match(/nextOffset: (\d+)/)![1])
    expect(results.readText(resultId, nextOffset, 12)).toMatchObject({ text: value.slice(nextOffset, nextOffset + 12), complete: false })
    expect(results.readText(resultId, value.length - 2)).toMatchObject({ text: '终点', complete: true, nextOffset: null })
    expect(fixture.sessionIds('tools/call')).toHaveLength(1)
    await service.setEnabled('http', false)
    expect(() => results.describe(resultId)).toThrow('TOOL_RESULT_UNAVAILABLE_OR_EXPIRED')
    lifetime.abort()
  })

  it.each([gone, uninitialized])('preserves bound tools across a server-side HTTP $status session expiry', async (error) => {
    const fixture = await serverFixture({ stateful: true })
    const { service, execute } = await bindHttpTool(fixture.base)
    fixture.rejectRequests(request => request.sessionId === 'session-1' ? error : undefined)
    const results = await Promise.all(['one', 'two'].map(execute))
    expect(results).toMatchObject(['one', 'two'].map(text => ({ content: [{ type: 'text', text }], isError: false })))
    expect(fixture.sessionIds('initialize')).toEqual([undefined, undefined])
    expect(fixture.sessionIds('tools/list')).toEqual(['session-1', 'session-1', 'session-2'])
    expect(fixture.sessionIds('tools/call')).toEqual(['session-2', 'session-2'])
    expect(service.state('http')).toMatchObject({ status: 'ready', errorCode: null })
  })

  const unknownSession = { status: 404, code: -32001, message: 'Session not found' }
  it.each([uninitialized, unknownSession])('revalidates and retries read-only calls on a rejected session (HTTP $status)', async (error) => {
    const fixture = await serverFixture({ stateful: true })
    const { execute } = await bindHttpTool(fixture.base)
    fixture.expireOnCall(error)
    const results = await Promise.all(['one', 'two'].map(execute))
    expect(results.map(result => result.content)).toEqual(['one', 'two'].map(text => [{ type: 'text', text }]))
    expect(fixture.sessionIds('initialize')).toEqual([undefined, undefined])
    expect(fixture.sessionIds('tools/call').filter(id => id === 'session-2')).toHaveLength(2)
  })

  it.each([gone, { ...uninitialized, id: 1 }, { status: 502, code: -32000, message: 'Bad Gateway' }])('does not replay an ambiguous tool response $status / $message', async (error) => {
    const fixture = await serverFixture({ stateful: true })
    const { execute } = await bindHttpTool(fixture.base)
    fixture.rejectRequests(request => request.method === 'tools/call' ? error : undefined)
    expect(await execute('once')).toMatchObject({ isError: true })
    expect(fixture.sessionIds('tools/call')).toEqual(['session-1'])
    expect(fixture.sessionIds('initialize')).toHaveLength(1)
  })

  it('leaves a failed read alone when the server still accepts the same session', async () => {
    const fixture = await serverFixture({ stateful: true })
    const { execute } = await bindHttpTool(fixture.base)
    fixture.rejectRequests(request => request.method === 'tools/call' ? uninitialized : undefined)
    expect(await execute('once')).toMatchObject({ details: { code: 'MCP_SESSION_EXPIRED' } })
    expect(fixture.sessionIds('tools/call')).toEqual(['session-1'])
    expect(fixture.sessionIds('initialize')).toHaveLength(1)
  })

  it('does not replay a dispatched read when the response is lost', async () => {
    const fixture = await serverFixture({ stateful: true })
    const { execute } = await bindHttpTool(fixture.base)
    fixture.interruptCalls()
    expect(await execute('once')).toMatchObject({ isError: true })
    expect(fixture.sessionIds('tools/call')).toEqual(['session-1'])
  })

  it('lets an in-flight write finish while new reads reconnect', async () => {
    const started = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const fixture = await serverFixture({ stateful: true, beforeResult: (request) => {
      if (request.toolName === 'write') {
        started.resolve()
        return finish.promise
      }
    } })
    const client = session(fixture.base)
    await client.listTools()
    const write = client.callTool('write', { value: 'committed' })
    const result = Promise.allSettled([write])
    try {
      await started.promise
      fixture.rejectRequests(request => request.sessionId === 'session-1' ? uninitialized : undefined)
      await client.listTools()
      expect(await client.callTool('echo', { value: 'read' })).toMatchObject({ content: [{ text: 'read' }] })
    }
    finally {
      finish.resolve()
    }
    expect(await result).toMatchObject([{ status: 'fulfilled', value: { content: [{ text: 'committed' }] } }])
    expect(fixture.sessionIds('tools/call')).toEqual(['session-1', 'session-2'])
  })

  it('stops a read retry when the replacement session advertises a write', async () => {
    const fixture = await serverFixture({ stateful: true })
    const { execute, service } = await bindHttpTool(fixture.base)
    fixture.expireOnCall(uninitialized, fixture.changeAnnotations)
    expect(await execute('once')).toMatchObject({ details: { code: 'MCP_TOOL_CHANGED' } })
    expect(service.state('http')).toMatchObject({ status: 'ready', errorCode: null })
    expect(fixture.sessionIds('initialize')).toHaveLength(2)
    expect(fixture.sessionIds('tools/call')).toEqual(['session-1'])
  })

  it('stops after the replacement session also rejects the read', async () => {
    const fixture = await serverFixture({ stateful: true })
    const { execute } = await bindHttpTool(fixture.base)
    const rejectedIds = new Set<string | undefined>()
    fixture.rejectRequests((request) => {
      if (request.method === 'tools/call')
        rejectedIds.add(request.sessionId)
      return rejectedIds.has(request.sessionId) ? uninitialized : undefined
    })
    expect(await execute('once')).toMatchObject({ details: { code: 'MCP_SESSION_EXPIRED' } })
    expect(fixture.sessionIds('tools/call')).toEqual(['session-1', 'session-2'])
    expect(fixture.sessionIds('initialize')).toHaveLength(2)
  })

  it('does not replay after receiving progress from the first execution', async () => {
    const acknowledged = Promise.withResolvers<void>()
    const fixture = await serverFixture({ stateful: true, progressAcknowledged: acknowledged.promise })
    const { tool } = await bindHttpTool(fixture.base)
    fixture.expireOnCall(uninitialized)
    const result = await tool.execute('progress', { value: 'once' }, undefined, (update) => {
      if (typeof update.details === 'object' && update.details !== null && 'progress' in update.details && update.details.progress === 1)
        acknowledged.resolve()
    }, {} as never)
    expect(result).toMatchObject({ details: { code: 'MCP_SESSION_EXPIRED' } })
    expect(fixture.sessionIds('tools/call')).toEqual(['session-1'])
    expect(fixture.sessionIds('initialize')).toHaveLength(1)
  })

  it.each([{}, { readOnlyHint: true, destructiveHint: true }])('does not retry tools with missing or contradictory safety annotations %j', async (annotations) => {
    const fixture = await serverFixture({ stateful: true, annotations })
    const { execute } = await bindHttpTool(fixture.base)
    fixture.expireOnCall(uninitialized)
    expect(await execute('once')).toMatchObject({ details: { code: 'MCP_SESSION_EXPIRED' } })
    expect(fixture.sessionIds('tools/call')).toEqual(['session-1'])
    expect(fixture.sessionIds('initialize')).toHaveLength(1)
  })

  it('stops a cancelled call during catalog revalidation', async () => {
    const controller = new AbortController()
    const fixture = await serverFixture({ stateful: true })
    const { tool } = await bindHttpTool(fixture.base)
    let expired = false
    fixture.rejectRequests((request) => {
      if (request.method === 'tools/call')
        expired = true
      if (expired && request.method === 'tools/list')
        controller.abort()
      return expired && request.sessionId === 'session-1' ? uninitialized : undefined
    })
    await expect(tool.execute('cancel', {}, controller.signal, undefined, {} as never)).rejects.toMatchObject({ name: 'AbortError' })
    expect(fixture.sessionIds('tools/call')).toEqual(['session-1'])
  })

  it.each([gone, uninitialized])('does not replay a write when tools/call returns HTTP $status', async (error) => {
    const fixture = await serverFixture({ stateful: true, toolNames: ['write'] })
    fixture.changeAnnotations()
    const { execute } = await bindHttpTool(fixture.base)
    fixture.expireOnCall(error)
    expect(await execute('first')).toMatchObject({ isError: true, details: { code: 'MCP_SESSION_EXPIRED' } })
    expect(fixture.sessionIds('tools/call')).toEqual(['session-1'])
    expect(await execute('second')).toMatchObject({ isError: false, content: [{ type: 'text', text: 'second' }] })
    expect(fixture.sessionIds('tools/call')).toEqual(['session-1', 'session-2'])
    expect(fixture.sessionIds('initialize')).toEqual([undefined, undefined])
  })

  it.each([
    { stateful: true, error: { ...uninitialized, code: -32602 } },
    { stateful: true, error: { ...uninitialized, message: 'Bad Request: Invalid cursor' } },
    { stateful: false, error: gone },
    { stateful: false, error: uninitialized },
  ])('does not reinitialize for $error.status/$error.code/$error.message with stateful=$stateful', async ({ stateful, error }) => {
    const fixture = await serverFixture({ stateful })
    const client = session(fixture.base)
    await client.listTools()
    fixture.rejectRequests(request => request.method === 'tools/list' ? error : undefined)
    await expect(client.listTools()).rejects.toThrow()
    fixture.rejectRequests()
    expect(await client.listTools()).toMatchObject([{ name: 'echo' }])
    expect(fixture.sessionIds('initialize')).toEqual([undefined])
    const expectedId = stateful ? 'session-1' : undefined
    expect(fixture.sessionIds('tools/list')).toEqual([expectedId, expectedId, expectedId])
  })

  it('stops after one replacement when the server also rejects the fresh session', async () => {
    const fixture = await serverFixture({ stateful: true })
    const client = session(fixture.base)
    await client.listTools()
    fixture.rejectRequests(request => request.method === 'tools/list' ? gone : undefined)
    await expect(client.listTools()).rejects.toMatchObject({ code: 'MCP_SESSION_EXPIRED' })
    expect(fixture.sessionIds('initialize')).toEqual([undefined, undefined])
    expect(fixture.sessionIds('tools/list')).toEqual(['session-1', 'session-1', 'session-2'])
  })
})

describe('mCP HTTP and authorization', () => {
  it.each([
    new AuthorizationServerMismatchError('https://original.example', 'https://changed.example'),
    new IssuerMismatchError('authorization_response', 'https://original.example', 'https://changed.example'),
    new IssuerMismatchError('metadata', 'https://original.example', 'https://changed.example'),
  ])('reports an issuer mismatch as failed authentication', (error) => {
    expect(mcpErrorCode(error)).toBe('MCP_AUTHENTICATION_FAILED')
  })

  it.each([true, false])('discovers every tool across modern=%s paginated catalogs', async (modern) => {
    const names = ['first', 'second', 'third', 'fourth', 'fifth']
    const fixture = await serverFixture({ modern, toolNames: names, pageSize: 2 })
    expect((await session(fixture.base).listTools()).map(tool => tool.name)).toEqual(names)
    expect(fixture.requests.filter(request => request.method === 'tools/list')).toHaveLength(3)
  })

  it('rejects a catalog exceeding the page budget instead of publishing a partial list', async () => {
    const fixture = await serverFixture({ toolNames: Array.from({ length: 21 }, (_, index) => `tool_${index}`), pageSize: 1 })
    await expect(session(fixture.base).listTools()).rejects.toMatchObject({ data: { listMaxPages: 20 } })
    expect(fixture.requests.filter(request => request.method === 'tools/list')).toHaveLength(20)
  })

  it('keeps global tool ownership through reconnects, catalog changes and cached restart', async () => {
    const maps = await serverFixture({ toolNames: ['routing__search'] })
    const routing = await serverFixture({ toolNames: ['search'] })
    const database = openBuddyDatabase({ databasePath: ':memory:' })
    const repository = createConnectorRepository(database)
    const service = new McpConnectorService({ connectors: repository, secrets: { read: async () => null, write: async () => {}, delete: async () => {} } })
    cleanup.push(async () => {
      await service.close()
      database.close()
    })
    await service.upsert({ id: 'maps-id', name: 'Maps', toolNamespace: 'maps', url: `${maps.base}/mcp`, transport: 'streamable-http', enabled: false, credentialRef: null })
    await service.setEnabled('maps-id', true)
    await service.test('maps-id')
    const originalName = service.getTools().tools[0]!.name
    expect(originalName).toBe('mcp__maps__routing__search')
    await service.upsert({ id: 'routing-id', name: 'Routing', toolNamespace: 'maps__routing', url: `${routing.base}/mcp`, transport: 'streamable-http', enabled: false, credentialRef: null })
    await service.setEnabled('routing-id', true)
    await service.test('routing-id')
    const snapshot = service.getTools()
    const mapsName = snapshot.disclosure.find(policy => policy.source.id === 'maps-id')!.tools[0]!.name
    const routingName = snapshot.disclosure.find(policy => policy.source.id === 'routing-id')!.tools[0]!.name
    expect(mapsName).toBe(originalName)
    expect(routingName).not.toBe(originalName)
    expect(snapshot.tools).toHaveLength(2)
    expect(snapshot.classifications.size).toBe(2)
    for (const [name, id, remoteName] of [[mapsName, 'maps-id', 'routing__search'], [routingName, 'routing-id', 'search']] as const) {
      expect(snapshot.classifications.get(name)?.approval?.reuse?.operation).toEqual([id, expect.any(Number), remoteName])
      const tool = snapshot.tools.find(tool => tool.name === name)!
      expect(await tool.execute('call', { value: id }, undefined, undefined, {} as never)).toMatchObject({ content: [{ type: 'text', text: id }] })
    }
    expect(maps.requests.filter(request => request.method === 'tools/call')).toMatchObject([{ toolName: 'routing__search' }])
    expect(routing.requests.filter(request => request.method === 'tools/call')).toMatchObject([{ toolName: 'search' }])
    await service.setEnabled('maps-id', false)
    expect(service.getTools().tools.map(tool => tool.name)).toEqual([routingName])
    await service.setEnabled('maps-id', true)
    await service.test('maps-id')
    maps.setTools([])
    await service.test('maps-id')
    expect(service.getTools().tools.map(tool => tool.name)).toEqual([routingName])
    maps.setTools(['routing__search'])
    await service.test('maps-id')
    const rebuilt = service.getTools()
    expect(rebuilt.tools.map(tool => tool.name)).toEqual(snapshot.tools.map(tool => tool.name))
    await service.setEnabled('maps-id', false)
    await service.close()
    const preview = new McpConnectorService({ connectors: repository, secrets: { read: async () => null, write: async () => {}, delete: async () => {} } })
    try {
      expect(preview.getTools().tools.map(tool => tool.name)).toEqual([routingName])
      expect(preview.state('routing-id').status).toBe('idle')
    }
    finally {
      await preview.close()
    }
  })

  it('keeps a key-authenticated connection usable when browser sign-in is requested accidentally', async () => {
    const fixture = await serverFixture()
    const database = openBuddyDatabase({ databasePath: ':memory:' })
    let opened = false
    const service = new McpConnectorService({ connectors: createConnectorRepository(database), secrets: { read: async () => null, write: async () => {}, delete: async () => {} }, openExternal: async () => {
      opened = true
    } })
    cleanup.push(async () => {
      await service.close()
      database.close()
    })
    await service.upsert({ id: 'key', name: 'Maps', url: `${fixture.base}/mcp?key=fixture-key`, transport: 'streamable-http', enabled: false, credentialRef: null })
    expect(service.state('key')).toMatchObject({ status: 'disabled', updatedAt: null })
    expect(await service.test('key')).toMatchObject({ status: 'ready', authorization: null, toolCount: 1 })
    expect(service.state('key').status).toBe('disabled')
    expect(service.getTools().tools).toEqual([])
    await service.setEnabled('key', true)
    await vi.waitUntil(() => service.state('key').status === 'ready')
    const requestsBeforeLogin = fixture.requests.length
    service.login('key')
    await vi.waitUntil(() => fixture.requests.length > requestsBeforeLogin && service.state('key').status === 'ready')
    expect(opened).toBe(false)
    const tool = service.getTools().tools[0]!
    expect(await tool.execute('call', { value: 'route' }, undefined, undefined, {} as never)).toMatchObject({ content: [{ type: 'text', text: 'route' }], details: { isError: false } })
    expect(await loginMcpOAuth({ url: `${fixture.base}/mcp?key=fixture-key`, signal: new AbortController().signal, openExternal: async () => {
      opened = true
    } })).toBeNull()
    expect(opened).toBe(false)
  })

  it.each([401, 403] as const)('reports rejected credentials without inventing browser sign-in for HTTP %s', async (denied) => {
    const fixture = await serverFixture({ denied })
    const database = openBuddyDatabase({ databasePath: ':memory:' })
    const service = new McpConnectorService({ connectors: createConnectorRepository(database), secrets: { read: async () => null, write: async () => {}, delete: async () => {} } })
    cleanup.push(async () => {
      await service.close()
      database.close()
    })
    await service.upsert({ id: 'manual', name: 'Manual credentials', url: `${fixture.base}/mcp`, transport: 'streamable-http', enabled: false, credentialRef: null })
    expect(await service.test('manual')).toMatchObject({ authorization: 'credentials', errorCode: denied === 401 ? 'MCP_AUTHENTICATION_REQUIRED' : 'MCP_ACCESS_DENIED' })
  })

  it.each([true, false])('negotiates modern=%s and carries manual credentials across discovery and execution', async (modern) => {
    const fixture = await serverFixture({ modern })
    const client = session(fixture.base)
    expect(await client.listTools()).toMatchObject([{ name: 'echo' }])
    expect(await client.callTool('echo', { value: 'hello' })).toMatchObject({ content: [{ type: 'text', text: 'hello' }] })
    expect(fixture.requests.every(request => request.authorization === 'Bearer fixture-manual')).toBe(true)
    expect(fixture.requests.some(request => request.method === 'initialize')).toBe(!modern)
  })

  it('blocks an old read-only definition after a server changes its side effects', async () => {
    const fixture = await serverFixture({ modern: true })
    const database = openBuddyDatabase({ databasePath: ':memory:' })
    const service = new McpConnectorService({ connectors: createConnectorRepository(database), secrets: { read: async () => null, write: async () => {}, delete: async () => {} } })
    cleanup.push(async () => {
      await service.close()
      database.close()
    })
    await service.upsert({ id: 'http', name: 'HTTP', url: `${fixture.base}/mcp`, transport: 'streamable-http', enabled: false, credentialRef: null })
    await service.setEnabled('http', true)
    await vi.waitUntil(() => service.state('http').status === 'ready')
    const snapshot = service.getTools()
    const tool = snapshot.tools[0]!
    expect(snapshot.classifications.get(tool.name)).toMatchObject({ access: 'network', requireApproval: true })
    fixture.changeAnnotations()
    expect(await tool.execute('call', { value: 'hello' }, undefined, undefined, {} as never)).toMatchObject({ details: { code: 'MCP_TOOL_CHANGED' } })
    expect(fixture.requests.some(request => request.method === 'tools/call')).toBe(false)
  })

  it('preserves existing credentials when a browser authorization is denied', async () => {
    const fixture = await serverFixture({ modern: true, oauth: true })
    const database = openBuddyDatabase({ databasePath: ':memory:' })
    let secret: unknown = { type: 'http', bearerToken: 'previous-fixture-token' }
    const service = new McpConnectorService({
      connectors: createConnectorRepository(database),
      secrets: {
        read: async () => secret as never,
        write: async (_id, value) => { secret = value },
        delete: async () => { secret = null },
      },
      openExternal: async (value) => {
        const url = new URL(value)
        const callback = new URL(url.searchParams.get('redirect_uri')!)
        callback.searchParams.set('state', url.searchParams.get('state')!)
        callback.searchParams.set('error', 'access_denied')
        await fetch(callback)
      },
    })
    cleanup.push(async () => {
      await service.close()
      database.close()
    })
    await service.upsert({ id: 'http', name: 'HTTP', url: `${fixture.base}/mcp`, transport: 'streamable-http', enabled: false, credentialRef: null })
    await service.saveCredential('http', secret as never)
    expect(await service.test('http')).toMatchObject({ authorization: 'oauth', status: 'needs_auth' })
    expect(service.state('http')).toMatchObject({ authorization: 'oauth', status: 'disabled', errorCode: 'MCP_AUTHENTICATION_REQUIRED' })
    service.login('http')
    await vi.waitUntil(() => service.state('http').errorCode === 'MCP_AUTHENTICATION_FAILED')
    expect(secret).toEqual({ type: 'http', bearerToken: 'previous-fixture-token' })
  })

  it('does not start authorization while the connection target is being saved', async () => {
    const fixture = await serverFixture({ modern: true, oauth: true })
    const database = openBuddyDatabase({ databasePath: ':memory:' })
    const saving = Promise.withResolvers<void>()
    const finishSave = Promise.withResolvers<void>()
    let opened = false
    let secret: unknown = null
    const service = new McpConnectorService({
      connectors: createConnectorRepository(database),
      secrets: {
        read: async () => secret as never,
        delete: async () => { secret = null },
        write: async (_id, value) => {
          secret = value
          if (value.type === 'http' && value.bearerToken === 'new-target-token') {
            saving.resolve()
            await finishSave.promise
          }
        },
      },
      openExternal: async () => { opened = true },
    })
    cleanup.push(async () => {
      finishSave.resolve()
      await service.close()
      database.close()
    })
    const config = { id: 'http', name: 'HTTP', url: `${fixture.base}/mcp`, transport: 'streamable-http' as const, enabled: false, credentialRef: null }
    await service.upsert(config)
    expect(await service.test('http')).toMatchObject({ authorization: 'oauth' })
    const pendingSave = service.save({ config: { ...config, url: 'https://new.example/mcp' }, credential: { mode: 'replace', value: { type: 'http', bearerToken: 'new-target-token' } } })
    await saving.promise
    service.login('http')
    finishSave.resolve()
    await pendingSave
    expect(opened).toBe(false)
    expect(secret).toEqual({ type: 'http', bearerToken: 'new-target-token' })
    expect(service.list()[0]?.url).toBe('https://new.example/mcp')
  })

  it('completes loopback OAuth with state, PKCE and issuer binding', async () => {
    const fixture = await serverFixture({ modern: true, oauth: true })
    let callbackUrl = ''
    const credential = await loginMcpOAuth({ url: `${fixture.base}/mcp`, signal: new AbortController().signal, openExternal: async (value) => {
      const url = new URL(value)
      expect(url.searchParams.get('code_challenge_method')).toBe('S256')
      fixture.challenge(url.searchParams.get('code_challenge')!)
      const callback = new URL(url.searchParams.get('redirect_uri')!)
      callbackUrl = callback.href
      callback.searchParams.set('code', 'fixture-code')
      callback.searchParams.set('state', 'wrong-state')
      expect((await fetch(callback)).status).toBe(400)
      callback.searchParams.set('state', url.searchParams.get('state')!)
      callback.searchParams.set('iss', fixture.base)
      expect((await fetch(callback)).status).toBe(200)
    } })
    expect(credential).not.toBeNull()
    if (!credential)
      throw new Error('Expected OAuth tokens')
    expect(credential.tokens).toMatchObject({ access_token: 'fixture-access', issuer: fixture.base })
    expect(credential.clients[fixture.base]?.client_id).toBe('fixture-client')
    const provider = new McpOAuthProvider({ credential, signal: new AbortController().signal, save: async () => {} })
    expect(provider.tokens({ issuer: 'https://another.example' })).toBeUndefined()
    expect(provider.clientInformation({ issuer: 'https://another.example' })).toBeUndefined()
    expect(provider.tokens()?.access_token).toBe('fixture-access')
    await expect(fetch(callbackUrl)).rejects.toThrow()
    await expect(provider.redirectToAuthorization(new URL('https://example.com'))).rejects.toMatchObject({ code: 'MCP_AUTHENTICATION_REQUIRED' })
  })

  it('closes the callback listener when sign-in is cancelled', async () => {
    const fixture = await serverFixture({ modern: true, oauth: true })
    const controller = new AbortController()
    let callbackUrl = ''
    await expect(loginMcpOAuth({ url: `${fixture.base}/mcp`, signal: controller.signal, openExternal: async (value) => {
      callbackUrl = new URL(value).searchParams.get('redirect_uri')!
      controller.abort()
    } })).rejects.toMatchObject({ code: 'MCP_AUTHENTICATION_CANCELLED' })
    await expect(fetch(callbackUrl)).rejects.toThrow()
  })
})
