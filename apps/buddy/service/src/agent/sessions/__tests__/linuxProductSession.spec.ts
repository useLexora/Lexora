import type { AssistantMessage, ToolCall } from '@earendil-works/pi-ai'
import type { BuddySettings } from '../../../../../shared/buddies/buddySettings'
import type { BuddyCapabilityServices } from '../../../createBuddyCapabilityFactory'
import type { SpaceFileService } from '../../../spaces/SpaceFileService'
import type { SpaceRecord } from '../../../storage/spaceRepository'
import type { BuddySessionExtensionServices } from '../../extensions/createBuddySessionExtensions'
import type { BuddySessionFactoryOptions } from '../BuddySessionFactory'
import { Buffer } from 'node:buffer'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools, InMemoryCredentialStore } from '@earendil-works/pi-ai'
import { ModelRuntime, SessionManager } from '@earendil-works/pi-coding-agent'
import { strToU8, zipSync } from 'fflate'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { currentPlatform } from '../../../../../platform/currentPlatform'
import { AttachmentInputMaterializer } from '../../../attachments/AttachmentInputMaterializer'
import { InputMaterialProjector } from '../../../attachments/InputMaterialProjector'
import { MutationCoordinator } from '../../../changes/MutationCoordinator'
import { assertInputReferencesReadable } from '../../../chat/ChatInputPreparation'
import { createMcpTools } from '../../../connectors/mcp/createMcpTools'
import { createBuddyCapabilityFactory } from '../../../createBuddyCapabilityFactory'
import { createBuddyInputReference } from '../../context/BuddyInputReference'
import { CodemodeWorkerPool } from '../../execution/CodemodeWorkerPool'
import { createBuddySessionExtensions } from '../../extensions/createBuddySessionExtensions'
import { BuddySessionBlueprintService } from '../BuddySessionBlueprintService'
import { BuddySessionFactory } from '../BuddySessionFactory'
import { createIsolatedBuddySession } from './isolatedBuddySession'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse())
    await cleanup()
})

const cwd = '/home/guest/linux project'
const ssh = { alias: 'build-server', identity: 'a'.repeat(64), user: 'guest', uid: 1000, home: '/home/guest' }
const wsl = { distributionName: 'Test Linux', distributionId: '15676d7b-527b-4e45-a5d0-caf792b3b4e7', user: 'guest', uid: 1000, home: '/home/guest' }
const referenceTools = ['lexora_reference_list', 'lexora_reference_read', 'lexora_session_search', 'lexora_session_read']

describe('linux product sessions in Pi', () => {
  it.each(['ssh', 'wsl'] as const)('routes files, web, discovery and references only to their intended services on %s', async (transport) => {
    const f = await fixture({ transport })
    expect(f.registered).toEqual(expect.arrayContaining([...referenceTools, 'ls', 'read', 'grep', 'find', 'edit', 'write', 'lexora_host_shell', 'lexora_web_search', 'lexora_web_fetch', 'lexora_output_present', 'lexora_agents', 'lexora_ask_user', 'lexora_wait_user', 'codemode']))
    expect(f.registered).not.toContain('bash')
    expect(f.registered).not.toContain('powershell')
    expect(f.registered.join(' ')).not.toMatch(/lexora_(?:shell|authorize_directory|plugin_build|system|skill_prepare)/)
    expect(f.registered).toEqual(expect.arrayContaining(['lexora_buddy_list', 'lexora_buddy_automation', 'lexora_browser_task_tabs', 'lexora_plugin_capabilities', f.mcpName]))
    expect(f.extensions.resourceRevisions).toContainEqual({ source: 'connector', id: 'mcp:scope', revision: 'http-only' })
    expect(f.extensions.toolCapabilities.snapshot.status).toBe('ready')
    expect(f.extensions.toolCapabilities.canUse(referenceTools, { model: f.model })).toBe(true)
    const discovered = await f.call('lexora_tool_search', { toolNames: [...referenceTools, 'bash'] })
    expect(JSON.parse(discovered)).toMatchObject({ notFound: ['bash'] })
    expect(f.requests.at(-1)?.names).toEqual(expect.arrayContaining(referenceTools))
    expect(f.requests[0]?.prompt).toContain(transport === 'ssh' ? ssh.alias : wsl.distributionName)
    expect(f.requests[0]?.prompt).toContain(`<cwd>\n${cwd}\n</cwd>`)
    expect(f.requests[0]?.prompt).toContain('Project instructions from Linux')
    expect(f.requests[0]?.prompt).not.toContain(f.root)
    expect(f.requests[0]?.prompt).not.toContain(ssh.identity)
    await f.call('lexora_tool_search', { toolNames: [f.mcpName, 'lexora_browser_open'] })
    expect(f.requests.at(-1)?.names).toContain(f.mcpName)
    expect(await f.call(f.mcpName, {})).toContain('service-only')
    expect(f.lastResult()?.isError).toBe(false)
    await f.call('lexora_browser_open', { path: 'note.txt' })
    expect(f.lastResult()?.isError).toBe(true)
    expect(await f.call('lexora_reference_list', {})).toContain('quote-id')
    expect(await f.call('lexora_reference_read', { sourceMessageId: 'user-message', referenceId: 'quote-id', kind: 'message', offset: 3000 })).toContain('snapshot-tail')
    expect(await f.call('lexora_session_search', { sessionId: 'other' })).toContain('referenced-message')
    expect(await f.call('lexora_session_read', { sessionId: 'other', source: { kind: 'message', messageId: 'referenced-message' } })).toContain('Referenced task answer')
    await f.call('lexora_session_read', { sessionId: 'other', source: { kind: 'artifact', artifactId: 'desktop' } })
    expect(f.lastResult()?.isError).toBe(true)
    const page = await f.call('lexora_web_fetch', { url: 'https://example.org/' })
    expect(page).toContain('outputTruncated')
    expect(JSON.stringify(f.lastResult())).not.toContain(f.root)
    expect(await f.call('codemode', { code: 'text(await tools.read({path:"note.txt"})); text({host:"bash" in tools,agents:"lexora_agents" in tools,ask:"lexora_ask_user" in tools})' })).toContain('"host":false,"agents":false,"ask":false')
    expect(JSON.stringify(f.lastResult())).toContain('Linux-only text')
    await f.call('codemode', { code: 'text(await tools.write({path:"note.txt", content:"updated remotely"}))' })
    expect(f.remote.get('note.txt')).toBe('updated remotely')
    expect(f.captures).toMatchObject([{ scope: { kind: 'linux-file', path: `${cwd}/note.txt` }, grants: [] }])
    expect(await f.call('lexora_output_present', { paths: ['note.txt'] })).toContain('published-file')
    expect(f.outputs).toEqual(['updated remotely'])
    await f.call('lexora_output_present', { paths: [join(f.root, 'note.txt')] })
    expect(f.lastResult()?.isError).toBe(true)
    expect(f.outputs).toEqual(['updated remotely'])
    expect(await readFile(join(f.root, 'note.txt'), 'utf8')).toBe('desktop copy')
    await f.call('read', { path: join(f.root, 'note.txt') })
    expect(f.lastResult()?.isError).toBe(true)
    expect(JSON.stringify(f.lastResult())).not.toContain('desktop copy')
    f.extensions.updatePermissionSettings({ executionProfile: 'read_only', approvalPolicy: 'policy' })
    const readonlyTools = await f.call('codemode', { code: 'text({write:"write" in tools,edit:"edit" in tools,shell:"lexora_host_shell" in tools})' })
    expect(readonlyTools).toContain('"write":false,"edit":false,"shell":false')
  })

  it('invalidates the session identity on directory revision or SSH identity changes without exposing target roots as desktop grants', async () => {
    const f = await fixture({ transport: 'ssh' })
    const first = await f.blueprint()
    expect(first.grants.map(grant => grant.canonicalRoot)).toEqual([f.root])
    const next = await f.blueprint({ revision: 3 })
    expect(next.grantRevision).not.toBe(first.grantRevision)
    const moved = await f.blueprint({ identity: 'b'.repeat(64) })
    expect(moved.resources.revision).not.toBe(first.resources.revision)
  })

  it.each(['all', 'archive', 'text'] as const)('enforces %s role selection in archive discovery and CodeMode on read-only Linux', async (mode) => {
    const archive = 'lexora_reference_archive'
    const tools = mode !== 'text' ? [archive] : ['lexora_reference_list', 'lexora_reference_read']
    const f = await fixture({ transport: 'ssh', tools: mode === 'all' ? { mode } : { mode: 'selected', ids: tools.map(name => JSON.stringify(['builtin', 'reference_snapshot', name])) } })
    f.extensions.updatePermissionSettings({ executionProfile: 'read_only', approvalPolicy: 'policy' })
    const discover = JSON.parse(await f.call('lexora_tool_search', { toolNames: [archive] }))
    expect(f.extensions.toolCapabilities.canUse([archive], { model: f.model })).toBe(mode !== 'text')
    const args = { sourceMessageId: 'user-message', referenceId: 'guide', operation: 'read', memberId: 'entry-0' }
    if (mode === 'text') {
      expect(discover.notFound).toEqual([archive])
      expect(await f.call('codemode', { code: 'text({archive:"lexora_reference_archive" in tools})' })).toContain('"archive":false')
    }
    else {
      expect(f.requests.at(-1)?.names).toContain(archive)
      expect(await f.call(archive, { ...args, operation: 'search', query: 'SNAPSHOT' })).toContain('SNAPSHOT_ONLY')
      expect(await f.call(archive, args)).toContain('SNAPSHOT_ONLY')
      expect(await f.call('codemode', { code: `text(await tools.lexora_reference_archive(${JSON.stringify(args)}))` })).toContain('SNAPSHOT_ONLY')
    }
    expect([...f.remote.keys()]).toEqual(['note.txt'])
  })

  it('applies a selected role to discovery and nested calls, without enabling local fallbacks', async () => {
    const f = await fixture({ transport: 'ssh', tools: { mode: 'selected', ids: [JSON.stringify(['builtin', 'core', 'read'])] } })
    expect(f.extensions.toolCapabilities.canUse(referenceTools, { model: f.model })).toBe(false)
    expect(JSON.parse(await f.call('lexora_tool_search', { toolNames: [...referenceTools, 'write'] })).notFound).toEqual([...referenceTools, 'write'])
    expect(await f.call('codemode', { code: 'text({read:"read" in tools,write:"write" in tools,web:"lexora_web_fetch" in tools,shell:"lexora_host_shell" in tools})' })).toContain('"read":true,"write":false,"web":false,"shell":false')
    expect(f.remote.get('note.txt')).toBe('Linux-only text')
  })

  it.each(['session', 'snapshot', 'archive', 'hidden'] as const)('projects %s with actual retrieval availability at request time', async (kind) => {
    const f = await fixture({ transport: 'ssh' })
    const attached = kind === 'archive' || kind === 'hidden'
    const records = [
      { id: 'zip', name: 'guide.zip', sizeBytes: 5807129, mimeType: 'application/zip' },
      { id: 'notes', name: 'notes.md', sizeBytes: 63897, mimeType: 'text/markdown' },
    ].map(record => ({ ...record, conversationId: 'task', messageId: 'with-ref', draftId: null, storedPath: join(f.root, record.name), createdAt: '2026-01-01' }))
    const reader = {
      get: (id: string) => records.find(item => item.id === id)!,
      inspect: async (record: { sizeBytes: number }) => ({ isFile: true, size: record.sizeBytes }),
      read: unexpected,
    }
    const materializer = new AttachmentInputMaterializer({ reader, projector: new InputMaterialProjector(reader), imageDirectory: unexpected, listForConversation: unexpected })
    const blueprint = await f.blueprint()
    const run = {
      id: 'run',
      status: 'running',
      conversationId: 'task',
      branchId: 'branch',
      purpose: 'chat',
      approvalPolicy: blueprint.approvalPolicy,
      executionProfile: blueprint.executionProfile,
      piSessionFile: null,
      provider: f.model.provider,
      model: f.model.id,
    }
    const settings: BuddySessionFactoryOptions = {
      agentDirectory: join(f.root, 'agent'),
      conversationsDirectory: join(f.root, 'conversations'),
      getRunPermissionCeiling: () => undefined,
      models: { resolveAvailable: async () => f.model, resolveSession: async () => ({ model: f.model, runtime: f.runtime }) },
      runs: { findById: () => run } as unknown as BuddySessionFactoryOptions['runs'],
      conversations: { findById: () => ({ ...run, id: 'task', spaceId: 'space', deletedAt: null }) } as unknown as BuddySessionFactoryOptions['conversations'],
      tree: { open: async () => ({ manager: SessionManager.create(f.root, join(f.root, 'conversations', 'task', 'session', 'branch')), begin: async () => {}, finish: () => {} }) } as unknown as BuddySessionFactoryOptions['tree'],
      services: {
        ...f.services,
        delegation: undefined,
        prepareForRun: async (_signal, scope) => { expect(scope).toBe('http-only') },
        resolveToolExposure: tool => tool.name.startsWith('lexora_reference_') || referenceTools.includes(tool.name)
          ? kind === 'archive' && tool.name === 'lexora_reference_archive' ? 'on_demand' : 'hidden'
          : undefined,
        getInputProjection: (_task, id) => id !== 'with-ref'
          ? null
          : {
              resourceSnapshots: attached ? records.map(record => ({ resourceId: `${record.id}-resource`, attachmentId: record.id })) : [],
              ...kind === 'session' ? { hasSessionReferences: true } : { materialProjection: { deferredResourceIds: attached ? ['notes-resource'] : [], deferredReferences: !attached } },
            },
        attachmentService: {
          getInputMetadata: ids => ids.map(reader.get),
          materializeDocumentInputs: unexpected,
          prepareInputImages: async () => new Map(),
          materializeInputResources: materializer.materializeInputResources.bind(materializer),
        },
      },
    }
    const context = { generation: 0, runId: run.id, signal: new AbortController().signal, provider: f.model.provider, model: f.model.id, contextWindow: null, maxTokens: null, flushProjectedEvents: async () => {}, onToolExecutionAuthorized: async () => {}, onToolExecutionDenied: async () => {} }
    const { session } = await new BuddySessionFactory(settings).create({ blueprint, piSessionFile: null, runId: run.id, signal: context.signal })
    cleanups.push(() => session.shutdown('quit'))
    const send = async (messageId: string) => {
      const release = await session.activateTurn(context)
      try {
        await session.prompt('Inspect the new input', { inputReference: createBuddyInputReference({ prompt: 'Inspect the new input', messageId, images: [], attachmentIds: attached && messageId === 'with-ref' ? ['zip', 'notes'] : [] }) })
        return session.getInputContext?.().messages.at(-1)
      }
      finally { await release() }
    }
    if (attached) {
      expect(await send('with-ref')).toMatchObject({ stopReason: 'stop' })
      expect(await send('plain')).toMatchObject({ stopReason: 'stop' })
      expect(f.requests).toHaveLength(2)
      for (const request of f.requests) {
        expect(request.content).toContain('guide.zip')
        expect(request.content).toContain('notes-resource')
        expect(request.content).toContain('file_only')
        expect(request.content).not.toContain(f.root)
        expect(request.content).not.toContain('lexora_reference_read')
        expect(request.content.includes('lexora_reference_archive')).toBe(kind === 'archive')
      }
      return
    }
    expect(await send('with-ref')).toMatchObject({ stopReason: 'error', errorMessage: 'MODEL_INPUT_UNSUPPORTED' })
    expect(f.requests).toHaveLength(0)
    if (kind === 'session') {
      expect(await send('plain')).toMatchObject({ stopReason: 'stop' })
      expect(f.requests).toHaveLength(1)
    }
  })

  it('requires a complete retrieval pair for each deferred input, including when replaying with another role or model', () => {
    const tools = { mode: 'selected' as const, ids: referenceTools.map(name => JSON.stringify(['builtin', name.startsWith('lexora_session_') ? 'session_reference' : 'reference_snapshot', name])) }
    const sessions = [{ id: 'other', title: 'other' }]
    const projection = { deferredReferences: true, deferredResourceIds: ['text-file'] }
    expect(() => assertInputReferencesReadable(tools, true, sessions, projection)).not.toThrow()
    for (const unavailable of tools.ids) {
      const restricted = { ...tools, ids: tools.ids.filter(id => id !== unavailable) }
      expect(() => assertInputReferencesReadable(restricted, true, sessions, projection)).toThrow(expect.objectContaining({ code: 'MODEL_INPUT_UNSUPPORTED' }))
    }
    expect(() => assertInputReferencesReadable(tools, false, sessions)).toThrow(expect.objectContaining({ code: 'MODEL_INPUT_UNSUPPORTED' }))
    expect(() => assertInputReferencesReadable(tools, false, [])).not.toThrow()
    expect(() => assertInputReferencesReadable({ mode: 'none' }, false, [], { ...projection, deferredReferences: false })).not.toThrow()
  })

  it('rejects a restored target without a directory', async () => {
    await expect(fixture({ transport: 'ssh', unbound: true })).rejects.toMatchObject({ code: 'DIRECTORY_NOT_AUTHORIZED' })
  })

  it.each([true, false])('intersects selected tools with target capabilities, including an empty intersection (read=%s)', async (read) => {
    const ids = [JSON.stringify(['builtin', 'core', 'bash'])]
    if (read)
      ids.push(JSON.stringify(['builtin', 'core', 'read']), JSON.stringify(['builtin', 'browser', 'lexora_browser_task_tabs']))
    const f = await fixture({ transport: 'wsl', tools: { mode: 'selected', ids } })
    const unavailable = ['bash', 'write', 'lexora_host_shell', f.mcpName]
    const selected = ['read', 'lexora_browser_task_tabs']
    const result = JSON.parse(await f.call('lexora_tool_search', { toolNames: [...unavailable, 'lexora_browser_task_tabs'] }))
    expect(result.notFound).toEqual(read ? unavailable : [...unavailable, 'lexora_browser_task_tabs'])
    expect(f.requests.at(-1)?.names.filter(name => selected.includes(name)).sort()).toEqual(read ? selected.sort() : [])
    expect(await f.call('codemode', { code: 'text({read:"read" in tools,write:"write" in tools,shell:"lexora_host_shell" in tools})' })).toContain(`"read":${read},"write":false,"shell":false`)
  })
})

async function fixture(options: { transport: 'ssh' | 'wsl', unbound?: boolean, tools?: BuddySettings['tools'] }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'linux-product-session-')))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  await writeFile(join(root, 'note.txt'), 'desktop copy')
  const remote = new Map([['note.txt', 'Linux-only text']])
  const space = {
    id: 'space',
    revokedAt: null,
    additionalDirectories: [],
    ...options.transport === 'ssh' ? { ssh } : { wsl },
    primaryDirectory: options.unbound ? null : { id: 'directory', revision: 2, canonicalRoot: cwd, root: cwd },
  } as unknown as SpaceRecord
  const files = {
    locate: async ({ path }: { path: string }) => ({ path: posix.join(cwd, path), kind: path ? 'file' : 'directory', shellPath: null }),
    read: async () => ({ text: 'Project instructions from Linux', sizeBytes: 31 }),
    readLinuxBytes: async ({ path }: { path: string }) => Buffer.from(remote.get(path)!),
    openLinuxFile: async ({ path }: { path: string }) => {
      const bytes = Buffer.from(remote.get(path)!)
      return { path, identity: 'note', size: bytes.length, read: async (start: number, length: number) => bytes.subarray(start, start + length) }
    },
    writeLinuxText: async ({ path }: { path: string }, value: string) => remote.set(path, value),
  } as unknown as SpaceFileService
  const createBlueprint = ({ revision = 2, identity = ssh.identity } = {}) => new BuddySessionBlueprintService({
    files,
    spaces: { findById: () => ({
      ...space,
      ...space.ssh ? { ssh: { ...space.ssh, identity } } : {},
      primaryDirectory: space.primaryDirectory ? { ...space.primaryDirectory, revision } : null,
    }) },
    skills: { loadForSpace: async () => ({ diagnostics: [], paths: [], readRoots: [], references: [], revision: 'empty', skills: [] }), materializeForSpace: async () => [] },
    conversationGrants: { listActive: unexpected },
    paths: { spaceWorkspace: () => root, conversationWorkspace: unexpected, draftAttachments: unexpected },
  }).createForConversation({ spaceId: space.id, conversationId: 'task', branchId: 'branch', sessionMode: 'interactive', approvalPolicy: 'policy', executionProfile: 'workspace_write' })
  const blueprint = await createBlueprint()
  const outputs: string[] = []
  const captures: Parameters<BuddySessionExtensionServices['changeCaptureService']['beginInvocation']>[0][] = []
  const archiveBytes = Buffer.from(zipSync({ 'inside.md': strToU8('SNAPSHOT_ONLY') }))
  const scope = { conversationId: 'task', branchId: 'branch', throughSequence: 1 }
  const message = { role: 'assistant', id: 'referenced-message', content: 'Referenced task answer' }
  const mcp = createMcpTools({
    serverId: 'fixture',
    serverName: 'Test',
    namespace: 'test',
    generation: 1,
    tools: [{ name: 'lookup', inputSchema: { type: 'object', properties: {} } }],
    callTool: async () => ({ content: [{ type: 'text', text: 'service-only' }] }),
  })
  const product = {
    conversations: {
      findById: (id: string) => ({ id, title: id, activeBranchId: 'branch', deletedAt: null }),
      listBranchMessages: () => [message],
      listMessagePage: () => ({ items: [message], nextBeforeMessageId: null }),
    },
    executions: { find: () => ({ run: { id: 'run', ...scope, executionKind: 'root', status: 'running' } }) },
    publications: { listPublications: () => [] },
    references: {
      findRunScope: () => scope,
      readGraph: () => null,
      saveGraph: () => {},
      headSequence: () => 1,
      exclusions: () => [],
      referenceIds: () => ['other'],
      listModelFailures: () => new Map(),
      listReferences: (input: typeof scope) => ({ items: input.conversationId === 'task' ? [{ messageId: 'user-message', references: [{ id: 'other', title: 'other' }] }] : [], truncated: false }),
    },
    referenceSnapshots: {
      activeScope: () => scope,
      snapshots: () => ({ total: 1, items: [{ sourceMessageId: 'user-message', kind: 'message', quote: { id: 'quote-id', text: `${'x'.repeat(3000)}snapshot-tail`, source: {} } }] }),
      attachmentSnapshots: () => ({ total: 1, items: [{ sourceMessageId: 'user-message', referenceId: 'guide', attachmentId: 'zip' }] }),
    },
    webService: { fetch: async () => ({ ok: true, outputTruncated: true, content: 'web preview', contentPath: join(root, 'cache.txt') }) },
    artifactService: {
      presentOutputs: unexpected,
      presentLinuxOutputs: async ({ paths, workspace }: Parameters<BuddyCapabilityServices['artifactService']['presentLinuxOutputs']>[0]) => {
        outputs.push((await workspace.bytes(paths[0]!, 1024)).toString())
        return [{ id: 'published-file', kind: 'file', mimeType: 'text/plain' }]
      },
    },
    imageGenerationGateway: { supports: () => false },
    attachmentService: {
      listForConversation: () => [],
      getInputMetadata: () => [{ id: 'zip', name: 'guide.zip', mimeType: 'application/zip', sizeBytes: archiveBytes.length, storedPath: join(root, 'private') }],
      readSnapshotBytes: async () => archiveBytes,
    },
    connectorService: {
      getTools: (_signal: AbortSignal, writer: unknown, scope: string) => {
        if (scope !== 'http-only' || writer !== undefined)
          return unexpected()
        return { ...mcp, disclosure: [mcp.disclosure], available: () => true, resourceRevisions: [{ source: 'connector', id: 'mcp:scope', revision: scope }] }
      },
    },
    pluginCapabilities: async () => [],
  } as unknown as BuddyCapabilityServices
  const services: BuddySessionExtensionServices = {
    codemodeWorkers: new CodemodeWorkerPool(),
    mutations: new MutationCoordinator(),
    createCapabilities: createBuddyCapabilityFactory(currentPlatform, product),
    approvalService: { request: async () => ({ approvalId: 'approval', decision: 'approved_once' }) },
    attachmentService: {} as BuddySessionExtensionServices['attachmentService'],
    fileResources: {} as BuddySessionExtensionServices['fileResources'],
    changeCaptureService: {
      beginInvocation: async (input) => {
        captures.push(input)
        return { invocationId: input.invocationId, runId: input.runId }
      },
      finishInvocation: async () => ({ complete: true }),
      markPartial: unexpected,
    },
    directoryGrants: { grant: unexpected, assertCurrent: unexpected },
    questions: { ask: unexpected, wait: unexpected },
    delegation: { execute: unexpected, pending: unexpected, assertShellExecutionAllowed: unexpected },
    shells: { snapshot: unexpected },
  }
  cleanups.push(async () => {
    services.codemodeWorkers.dispose()
    await services.mutations.dispose()
  })
  const signal = new AbortController().signal
  const extensions = await createBuddySessionExtensions({ ...blueprint, services, signal, spaceId: space.id, toolScope: options.tools })
  cleanups.push(extensions.dispose)
  extensions.setCodemodeMode('on')
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false })
  const model = runtime.getModels().find(model => model.provider === 'anthropic')!
  await runtime.setRuntimeApiKey(model.provider, 'offline-fixture')
  const created = await createIsolatedBuddySession({ ...blueprint, cwd: root, agentDir: join(root, 'agent'), conversationsDirectory: join(root, 'conversations'), model, modelRuntime: runtime, getPermissionSettings: extensions.getPermissionSettings, inProcessExtensions: extensions.inProcessExtensions })
  cleanups.push(() => created.shutdown('quit'))
  extensions.runContext.current = { runId: 'run', signal, flushProjectedEvents: async () => {}, onToolExecutionAuthorized: async () => {} }
  const requests: { prompt: string, names: string[], content: string }[] = []
  let next: ToolCall | undefined
  vi.spyOn(runtime, 'streamSimple').mockImplementation((target, context) => {
    requests.push({ content: JSON.stringify(context.messages.filter(item => item.role === 'user')), prompt: getCurrentSystemPrompt(context.messages), names: getCurrentTools(context.messages).map(tool => tool.name) })
    const call = next
    next = undefined
    const message: AssistantMessage = {
      role: 'assistant',
      api: target.api,
      model: target.id,
      provider: target.provider,
      timestamp: Date.now(),
      stopReason: call ? 'toolUse' : 'stop',
      content: call ? [call] : [{ type: 'text', text: 'Done' }],
      usage: { input: 0, output: 0, totalTokens: 0, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    }
    const stream = createAssistantMessageEventStream()
    queueMicrotask(() => stream.push({ type: 'done', reason: call ? 'toolUse' : 'stop', message }))
    return stream
  })
  const lastResult = () => created.session.messages.filter(message => message.role === 'toolResult').at(-1)
  return {
    blueprint: createBlueprint,
    mcpName: mcp.tools[0]!.name,
    runtime,
    services,
    outputs,
    captures,
    registered: created.session.getAllTools().map(tool => tool.name),
    requests,
    extensions,
    model,
    root,
    remote,
    lastResult,
    async call(name: string, args: ToolCall['arguments']) {
      next = { type: 'toolCall', id: `call-${requests.length}`, name, arguments: args }
      await created.session.prompt('Run the operation')
      return lastResult()?.content.filter(block => block.type === 'text').map(block => block.text).join('\n') ?? ''
    },
  }
}

function unexpected(): never {
  throw new Error('Unexpected host operation')
}
