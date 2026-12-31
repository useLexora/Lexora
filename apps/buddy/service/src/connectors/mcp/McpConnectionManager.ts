import type { CallToolResult, OAuthClientProvider, Progress } from '@modelcontextprotocol/client'
import type { ConnectorCredential } from '../../../../shared/connectors/connectorCredentials'
import type { ConnectorErrorCode, ConnectorRuntimeState } from '../../../../shared/connectors/connectorState'
import type { McpToolExposure } from '../../../../shared/connectors/mcpToolExposure'
import type { Event, ListenerErrorHandler } from '../../../../shared/events/Emitter'
import type { ExtensionMcpViewResult, ExtensionMcpViewTarget } from '../../../../shared/extensions/extensionCapabilities'
import type { ConnectorRepository, McpServerRecord } from '../../storage/connectorRepository'
import type { ManagedMcpLaunchOptions } from './managedMcpLaunch'
import type { McpCatalogTool, McpConnectionDetails, McpConnectionEvent } from './mcpEvents'
import type { McpServerConfig } from './mcpSchemas'
import { createHash, randomUUID } from 'node:crypto'
import { Emitter } from '../../../../shared/events/Emitter'
import { copyEventSnapshot } from '../../../../shared/events/eventSnapshot'
import { openManagedMcpProgram } from './managedMcpLaunch'
import { mcpToolFingerprint, parseMcpCatalog, readMcpCatalog } from './mcpCatalog'
import { McpClientSession } from './McpClientSession'
import { McpClientError, mcpErrorCode } from './mcpErrors'
import { waitForMcpOperation } from './waitForMcpOperation'

interface Catalog {
  tools: readonly McpCatalogTool[]
  revision: string
  updatedAt: string
}

interface Connection {
  generation: number
  record: McpServerRecord
  controller: AbortController
  session: Promise<McpClientSession>
  calls: number
  retireAfterCalls: boolean
}

interface McpToolBinding {
  owner?: string
  generation: number
  exposure: McpToolExposure
  transport: McpServerRecord['transport']
}

export interface McpConnectionManagerOptions extends ManagedMcpLaunchOptions {
  repository: ConnectorRepository
  readCredential: (id: string) => Promise<ConnectorCredential | null>
  authProvider: (record: McpServerRecord, credential: ConnectorCredential | null, signal: AbortSignal) => OAuthClientProvider | undefined
  config: (record: McpServerRecord) => McpServerConfig
  onListenerError?: ListenerErrorHandler
  maxReconnectAttempts?: number
}

export class McpConnectionManager {
  readonly #options: McpConnectionManagerOptions
  readonly #catalogs = new Map<string, Catalog>()
  readonly #connections = new Map<string, Connection>()
  readonly #closing = new Map<string, Promise<void>>()
  readonly #paused = new Set<string>()
  readonly #generations = new Map<string, number>()
  readonly #states = new Map<string, Pick<ConnectorRuntimeState, 'status' | 'errorCode'>>()
  readonly #authorizations = new Map<string, ConnectorRuntimeState['authorization']>()
  readonly #refreshes = new Map<string, Promise<void>>()
  readonly #background = new Set<Promise<unknown>>()
  readonly #events: Emitter<McpConnectionEvent>
  readonly sourceId = randomUUID()
  #revision = 0
  #closed = false

  constructor(options: McpConnectionManagerOptions) {
    this.#options = options
    this.#events = new Emitter(options.onListenerError ?? (() => console.error('MCP_CONNECTION_OBSERVER_FAILED')))
    for (const { id, toolsJson, updatedAt } of options.repository.listCatalogs()) {
      try {
        const tools = copyEventSnapshot(readMcpCatalog(toolsJson))
        this.#catalogs.set(id, { tools, revision: catalogRevision(tools), updatedAt })
      }
      catch { options.repository.clearCatalog(id) }
    }
  }

  readonly onDidChange: Event<McpConnectionEvent> = (listener, options) => this.#events.event(listener, options)

  catalogRevision(id: string): string {
    return this.#catalogs.get(id)?.revision ?? catalogRevision([])
  }

  start(): void {
    const ids = this.#options.repository.list().filter(record => record.enabled).map(record => record.id)
    this.#track(Promise.all(Array.from({ length: Math.min(ids.length, 3) }, async () => {
      while (!this.#closed && ids.length) {
        const id = ids.shift()!
        await this.refresh(id).catch(() => {})
      }
    })))
  }

  pause(id: string): void {
    const available = this.available(id, this.generation(id))
    this.#paused.add(id)
    if (available)
      this.#publish(id, { type: 'availability', available: false })
  }

  resume(id: string): void {
    if (this.#paused.delete(id) && this.available(id, this.generation(id)))
      this.#publish(id, { type: 'availability', available: true })
  }

  clearCatalog(id: string): void {
    const previous = this.#catalogs.get(id)
    this.#options.repository.clearCatalog(id)
    this.#catalogs.delete(id)
    if (previous)
      this.#publish(id, { type: 'catalog', catalogRevision: catalogRevision([]), previousRevision: previous.revision, tools: [] })
  }

  warm(id: string): void {
    if (this.#options.repository.findById(id)?.enabled)
      this.#track(this.refresh(id).catch(() => {}))
  }

  generation(id: string): number {
    return this.#generations.get(id) ?? 0
  }

  catalog(id: string): readonly McpCatalogTool[] {
    return this.#catalogs.get(id)?.tools ?? Object.freeze([])
  }

  state(id: string, enabled = this.#options.repository.findById(id)?.enabled, requireSettledExit = false): ConnectorRuntimeState {
    // Revocation is published before reset moves the live connection into the close barrier.
    if (requireSettledExit && (this.#closing.has(id) || ((!enabled || this.#closed) && this.#connections.has(id))))
      throw new McpClientError('MCP_SERVER_UNAVAILABLE')
    const transient = this.#states.get(id)
    const status = this.#closed
      ? 'disabled'
      : transient?.status === 'connecting' || transient?.status === 'authenticating'
        ? transient.status
        : enabled ? transient?.status ?? 'idle' : 'disabled'
    return Object.freeze({ status, authorization: this.#authorizations.get(id) ?? null, errorCode: transient?.errorCode ?? null, toolCount: this.catalog(id).length, updatedAt: this.#catalogs.get(id)?.updatedAt ?? null })
  }

  setState(id: string, status: ConnectorRuntimeState['status'], errorCode: ConnectorErrorCode | null = null) {
    const previous = this.state(id)
    this.#states.set(id, { status, errorCode })
    this.#publishState(id, previous)
  }

  setAuthorization(id: string, authorization: ConnectorRuntimeState['authorization']) {
    const previous = this.state(id)
    this.#authorizations.set(id, authorization)
    this.#publishState(id, previous)
  }

  available(id: string, generation: number): boolean {
    return this.#available(this.#options.repository.findById(id), generation)
  }

  toolAvailable(id: string, binding: McpToolBinding): boolean {
    const record = this.#options.repository.findById(id)
    return binding.exposure !== 'hidden' && record?.transport === binding.transport && record.toolExposure === binding.exposure
      && this.#available(record, binding.generation)
  }

  #available(record: McpServerRecord | null, generation: number): boolean {
    if (!record?.enabled || this.#closed || this.#paused.has(record.id) || this.#closing.has(record.id) || generation !== this.generation(record.id))
      return false
    const connection = this.#connections.get(record.id)
    return (!connection || (!connection.retireAfterCalls && sameConnectionSource(connection.record, record)))
      && (record.transport !== 'stdio' || record.executionConfirmedAt !== null)
  }

  async reset(id: string, clearCatalog = false): Promise<void> {
    const previousGeneration = this.generation(id)
    this.#generations.set(id, previousGeneration + 1)
    this.#states.delete(id)
    this.#authorizations.delete(id)
    const refresh = this.#refreshes.get(id)
    const closing = this.#closeConnection(id)
    this.#publish(id, { type: 'generation', previousGeneration })
    if (clearCatalog)
      this.clearCatalog(id)
    await Promise.all([closing, refresh?.catch(() => {})])
  }

  #closeConnection(id: string): Promise<void> | undefined {
    const connection = this.#connections.get(id)
    if (!connection)
      return this.#closing.get(id)
    this.#connections.delete(id)
    const closing = connection.session.then(session => session.close(), () => {}).then(() => {
      this.#closing.delete(id)
      this.#publish(id, { type: 'cleanup', status: 'completed' })
      if (this.available(id, this.generation(id)))
        this.#publish(id, { type: 'availability', available: true })
    }, (error) => {
      // Keep an unconfirmed native exit as a barrier: neither a later stop nor a restart can claim success.
      if (!connection.record.managed || connection.record.transport !== 'stdio')
        this.#closing.delete(id)
      this.#publish(id, { type: 'cleanup', status: 'degraded' })
      throw error
    })
    this.#closing.set(id, closing)
    connection.controller.abort(new McpClientError('MCP_CONNECTOR_CHANGED'))
    return closing
  }

  refresh(id: string): Promise<void> {
    const current = this.#refreshes.get(id)
    if (current)
      return current
    const operation = this.#refresh(id)
    this.#refreshes.set(id, operation)
    void operation.finally(() => {
      if (this.#refreshes.get(id) === operation)
        this.#refreshes.delete(id)
    }).catch(() => {})
    return operation
  }

  async #refresh(id: string): Promise<void> {
    const record = this.#requireRecord(id)
    const generation = this.generation(id)
    const closing = this.#closing.get(id)
    if (closing) {
      await closing
      this.#assertCurrent(record, generation)
    }
    this.setState(id, 'connecting')
    try {
      const connection = this.#connection(record)
      const session = await connection.session
      const tools = copyEventSnapshot(parseMcpCatalog(await session.listTools(connection.controller.signal)))
      connection.controller.signal.throwIfAborted()
      if (generation !== this.generation(id))
        return
      this.#assertCurrent(record, generation)
      const previous = this.#catalogs.get(id)
      const updatedAt = new Date().toISOString()
      this.#options.repository.saveCatalog(id, JSON.stringify(tools), updatedAt)
      const revision = catalogRevision(tools)
      const previousState = this.state(id)
      this.#catalogs.set(id, { tools, revision, updatedAt })
      this.#states.set(id, { status: 'ready', errorCode: null })
      const snapshot = this.state(id)
      const events: McpConnectionEvent[] = []
      if (JSON.stringify(previousState) !== JSON.stringify(snapshot))
        events.push(this.#event(id, { type: 'state', snapshot }))
      if (previous?.revision !== revision)
        events.push(this.#event(id, { type: 'catalog', catalogRevision: revision, previousRevision: previous?.revision ?? null, tools }))
      this.#events.fireBatch(events)
    }
    catch (error) {
      if (generation !== this.generation(id) || this.#closed)
        return
      const code = mcpErrorCode(error)
      this.setState(id, code === 'MCP_AUTHENTICATION_REQUIRED' ? 'needs_auth' : 'error', code)
      throw error
    }
    finally {
      if (generation === this.generation(id) && !this.#options.repository.findById(id)?.enabled)
        await this.#closeConnection(id)
    }
  }

  async reconnect(id: string): Promise<void> {
    const record = this.#requireRecord(id)
    await this.reset(id)
    const generation = this.generation(id)
    if (record.managed && record.transport === 'stdio')
      this.#assertCurrent(record, generation)
    await this.refresh(id)
    if (record.managed && record.transport === 'stdio')
      this.#assertCurrent(record, generation)
  }

  async managedView(record: McpServerRecord, request: ExtensionMcpViewTarget['request'], signal?: AbortSignal): Promise<ExtensionMcpViewResult> {
    // A view is never a reason to create, refresh or reconnect a process.
    const connection = this.#connections.get(record.id)
    if (!record.managed || record.transport !== 'stdio' || !record.enabled || !record.executionConfirmedAt)
      throw new McpClientError('MCP_CONNECTOR_DISABLED')
    if (!connection || connection.retireAfterCalls || !sameConnectionSource(connection.record, record))
      throw new McpClientError('MCP_SERVER_UNAVAILABLE')
    const combined = signal ? AbortSignal.any([signal, connection.controller.signal]) : connection.controller.signal
    const session = await connection.session
    combined.throwIfAborted()
    const result = await session.managedView(request, combined)
    combined.throwIfAborted()
    this.#assertCurrent(record, connection.generation)
    return result
  }

  async callTool(id: string, binding: McpToolBinding, tool: McpCatalogTool, parameters: unknown, signal?: AbortSignal, onProgress?: (progress: Progress) => void): Promise<CallToolResult> {
    signal?.throwIfAborted()
    const revalidateTool = async () => {
      signal?.throwIfAborted()
      this.#assertAvailable(id, binding, tool)
      await waitForMcpOperation(this.refresh(id), signal)
      this.#assertAvailable(id, binding, tool)
    }
    await revalidateTool()
    const connection = this.#connection(this.#requireRecord(id))
    const session = await connection.session
    this.#assertAvailable(id, binding, tool)
    signal?.throwIfAborted()
    const combinedSignal = signal ? AbortSignal.any([signal, connection.controller.signal]) : connection.controller.signal
    connection.calls++
    try {
      const readOnly = tool.annotations?.readOnlyHint === true && tool.annotations.destructiveHint !== true
      const result = await session.callTool(tool.name, parameters, combinedSignal, onProgress, readOnly && !binding.owner ? revalidateTool : undefined, binding.owner)
      this.setState(id, 'ready')
      return result
    }
    catch (error) {
      if (!combinedSignal.aborted) {
        const code = mcpErrorCode(error, 'MCP_TOOL_FAILED')
        if (code !== 'MCP_TOOL_FAILED' && code !== 'MCP_TOOL_CHANGED')
          this.setState(id, code === 'MCP_AUTHENTICATION_REQUIRED' ? 'needs_auth' : 'error', code)
      }
      throw error
    }
    finally {
      connection.calls--
      if (connection.record.managed && connection.record.transport === 'stdio' && signal?.aborted)
        connection.retireAfterCalls = true
      if (connection.retireAfterCalls && !connection.calls && this.#connections.get(id) === connection)
        await this.reset(id)
    }
  }

  async quiesce(): Promise<void> {
    const states = new Map([...this.#connections.keys()].map(id => [id, this.state(id)]))
    this.#closed = true
    for (const [id, connection] of this.#connections) {
      connection.controller.abort()
      this.#publishState(id, states.get(id)!)
    }
    while (this.#refreshes.size || this.#background.size)
      await Promise.allSettled([...this.#refreshes.values(), ...this.#background])
  }

  async close(): Promise<void> {
    await this.quiesce()
    const ids = new Set([...this.#connections.keys(), ...this.#closing.keys()])
    const results = await Promise.allSettled([...ids].map(id => this.#closeConnection(id)))
    await Promise.allSettled([...this.#refreshes.values(), ...this.#background])
    this.#events.dispose()
    const failures = results.filter(result => result.status === 'rejected').map(result => result.reason)
    if (failures.length)
      throw new AggregateError(failures, 'MCP shutdown failed')
  }

  #connection(record: McpServerRecord): Connection {
    if (this.#closing.has(record.id))
      throw new McpClientError('MCP_SERVER_UNAVAILABLE')
    const existing = this.#connections.get(record.id)
    if (existing) {
      this.#assertCurrent(existing.record, existing.generation)
      return existing
    }
    const generation = this.generation(record.id)
    const controller = new AbortController()
    const connection: Connection = {
      calls: 0,
      retireAfterCalls: false,
      generation,
      record,
      controller,
      session: Promise.resolve().then(async () => {
        const credential = record.credentialRef ? await this.#options.readCredential(record.credentialRef) : null
        controller.signal.throwIfAborted()
        this.#assertCurrent(record, generation)
        if (credential?.type === 'oauth')
          this.setAuthorization(record.id, 'oauth')
        return new McpClientSession({
          config: this.#options.config(record),
          openProgram: record.managed && record.transport === 'stdio'
            ? signal => openManagedMcpProgram(this.#options, record, signal)
            : undefined,
          assertAvailable: () => this.#assertCurrent(record, generation),
          credential,
          authProvider: this.#options.authProvider(record, credential, controller.signal),
          onAuthorization: (kind) => {
            if (generation === this.generation(record.id) && !controller.signal.aborted)
              this.setAuthorization(record.id, kind)
          },
          maxReconnectAttempts: this.#options.maxReconnectAttempts,
          onRequestFailure: ({ method, errorCode, httpStatus, retrying }) => {
            if (generation === this.generation(record.id) && !controller.signal.aborted)
              this.#publish(record.id, { type: 'request-failure', method, errorCode, httpStatus, retrying })
          },
          onToolsChanged: () => {
            if (generation === this.generation(record.id) && !this.#closed)
              this.#track(this.refresh(record.id).catch(() => {}))
          },
          onUnavailable: (code) => {
            if (generation === this.generation(record.id) && !controller.signal.aborted) {
              this.setState(record.id, 'error', code)
            }
          },
        })
      }),
    }
    this.#connections.set(record.id, connection)
    return connection
  }

  #assertAvailable(id: string, binding: McpToolBinding, tool: McpCatalogTool): void {
    if (!this.toolAvailable(id, binding))
      throw new McpClientError('MCP_CONNECTOR_DISABLED')
    const current = this.catalog(id).find(candidate => candidate.name === tool.name)
    if (!current || mcpToolFingerprint(current) !== mcpToolFingerprint(tool))
      throw new McpClientError('MCP_TOOL_CHANGED')
  }

  #requireRecord(id: string): McpServerRecord {
    const record = this.#options.repository.findById(id)
    if (this.#closed || this.#paused.has(id) || this.#connections.get(id)?.retireAfterCalls || !record)
      throw new McpClientError('MCP_SERVER_UNAVAILABLE')
    if (record.managed && !record.enabled)
      throw new McpClientError('MCP_CONNECTOR_DISABLED')
    if (record.transport === 'stdio' && !record.executionConfirmedAt)
      throw new McpClientError('MCP_EXECUTION_CONFIRMATION_REQUIRED')
    return record
  }

  #assertCurrent(record: McpServerRecord, generation: number): void {
    const current = this.#requireRecord(record.id)
    if (generation !== this.generation(record.id) || !sameConnectionSource(record, current))
      throw new McpClientError('MCP_CONNECTOR_CHANGED')
  }

  #publishState(id: string, previous: ConnectorRuntimeState): void {
    const snapshot = this.state(id)
    if (JSON.stringify(previous) !== JSON.stringify(snapshot))
      this.#publish(id, { type: 'state', snapshot })
  }

  #publish(id: string, details: McpConnectionDetails): void {
    this.#events.fire(this.#event(id, details))
  }

  #event(id: string, details: McpConnectionDetails): McpConnectionEvent {
    return copyEventSnapshot({ ...details, sourceId: this.sourceId, revision: ++this.#revision, connectorId: id, generation: this.generation(id) })
  }

  #track(operation: Promise<unknown>) {
    this.#background.add(operation)
    void operation.finally(() => this.#background.delete(operation)).catch(() => {})
  }
}

function sameConnectionSource(previous: McpServerRecord, current: McpServerRecord): boolean {
  if (previous.transport !== current.transport)
    return false
  if (!previous.managed)
    return !current.managed
  return !!current.managed && previous.managed.extensionId === current.managed.extensionId
    && (previous.transport !== 'stdio' || (previous.managed.revision === current.managed.revision
      && previous.command === current.command && previous.executionConfirmedAt === current.executionConfirmedAt))
    && previous.url === current.url && previous.credentialRef === current.credentialRef
}

function catalogRevision(tools: readonly McpCatalogTool[]): string {
  return createHash('sha256').update(JSON.stringify(tools)).digest('hex')
}
