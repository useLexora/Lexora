import type { ExtensionAPI, ExtensionToolContext, ToolCallEvent, ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { BuddyExecutionProfile } from '../../../../shared/permissions/executionProfile'
import type { LinuxWorkspace } from '../../../../shared/spaces/linuxWorkspace'
import type { BuddyCapabilityContext } from '../../agent/extensions/BuddyCapability'
import type { LinuxFileTarget, SpaceFileService } from '../../spaces/SpaceFileService'
import type { SpaceRecord } from '../../storage/spaceRepository'
import type { ToolResultReference } from '../SessionToolResults'
import { Buffer } from 'node:buffer'
import { describe, expect, it } from 'vitest'
import { linuxWorkspaceKey } from '../../../../shared/spaces/linuxWorkspace'
import { SessionToolScope } from '../../agent/extensions/discovery/SessionToolScope'
import { createMcpTools } from '../../connectors/mcp/createMcpTools'
import { PermissionEngine } from '../../permissions/PermissionEngine'
import { ToolAuthorizationService } from '../../permissions/ToolAuthorizationService'
import { LinuxWriteRecoveryError } from '../../spaces/linuxBinaryWrite'
import { LinuxSessionWorkspace } from '../../spaces/LinuxSessionWorkspace'
import { SessionToolResults } from '../SessionToolResults'
import { RESULT_TOOLS } from '../toolResultContract'
import { createToolResultCapability } from '../toolResultExtension'

const user = { uid: 1000, user: 'guest', home: '/home/guest' }
const ssh = { ...user, alias: 'build', identity: 'a'.repeat(64) }
const wsl = { ...user, distributionName: 'Test', distributionId: '15676d7b-527b-4e45-a5d0-caf792b3b4e7' }
const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAOZRu8sAAAAASUVORK5CYII=', 'base64')
const binary = Buffer.from([37, 80, 68, 70, 45, 0, 255, 128, 1])
const read = RESULT_TOOLS.read.name
const copy = RESULT_TOOLS.copy.name

async function fixture(linuxWorkspace: LinuxWorkspace = ssh, profile: BuddyExecutionProfile = 'workspace_write') {
  const lifetime = new AbortController()
  const run = { runId: 'run', actorId: 'actor', branchId: 'branch', signal: lifetime.signal, flushProjectedEvents: async () => {}, onToolExecutionAuthorized: async () => {} }
  const results = new SessionToolResults({ signal: lifetime.signal, getOwner: () => run })
  const files = new Map<string, Buffer>()
  const state = { profile, approve: true, approvals: 0, allowImage: true, grant: 'root', beforeWrite: () => {} }
  const workspace = new LinuxSessionWorkspace({
    id: 'space',
    revokedAt: null,
    additionalDirectories: [],
    ...'alias' in linuxWorkspace ? { ssh: linuxWorkspace } : { wsl: linuxWorkspace },
    primaryDirectory: { id: 'root', revision: 1, root: '/work', canonicalRoot: '/work' },
  } as unknown as SpaceRecord, {
    async locate({ path }: LinuxFileTarget) {
      if (!files.has(path))
        throw new Error('FILE_NOT_FOUND')
      return { path: `/work/${path}`, kind: 'file' }
    },
    async writeLinuxBytes(target: LinuxFileTarget, bytes: Uint8Array, signal: AbortSignal) {
      signal.throwIfAborted()
      expect(target.expected.workspace).toMatchObject(linuxWorkspace)
      state.beforeWrite()
      if (files.has(target.path))
        throw new Error('EEXIST')
      files.set(target.path, Buffer.from(bytes))
    },
  } as unknown as SpaceFileService)
  const authorization = new ToolAuthorizationService({
    engine: new PermissionEngine({ platform: 'linux', classifyPath: ({ path, mode }) => workspace.classify(path, mode) }),
    approvalService: { request: async () => {
      state.approvals++
      return { approvalId: 'copy', decision: state.approve ? 'approved_once' : 'denied' }
    } },
    approvalAvailable: true,
    approvalPolicy: 'policy',
    executionProfile: state.profile,
    cwd: workspace.cwd,
    owner: { kind: 'space', id: 'space' },
    linuxTarget: { key: linuxWorkspaceKey(linuxWorkspace), binding: workspace.binding },
    getGrants: () => [],
  })
  const context: BuddyCapabilityContext = {
    signal: lifetime.signal,
    cwd: workspace.cwd,
    sessionMode: 'interactive',
    conversationId: 'conversation',
    getRunId: () => run.runId,
    grants: [],
    get executionProfile() { return state.profile },
    linuxWorkspace,
    linuxSessionWorkspace: {
      async classify(path, mode) { return { ...await workspace.classify(path, mode), grantId: state.grant } },
      bytes: workspace.bytes.bind(workspace),
      writeBytes: workspace.writeBytes.bind(workspace),
    },
    canUseImageReader: () => state.allowImage,
    linuxImageReading: {
      store: {} as never,
      async readImage({ images, question, signal }) {
        signal.throwIfAborted()
        expect(question).toBe('What is shown?')
        return { kind: 'native', images }
      },
    },
    assertExecutionPermit(toolCallId, toolName, input) {
      const permit = authorization.getExecutionPermit({ toolCallId, toolName, input }, run)
      if (!permit || !authorization.isPermitCurrent(permit, run))
        throw new Error('TOOL_AUTHORIZATION_EXPIRED')
    },
  }
  const capability = createToolResultCapability(context, results)
  const tools = new Map<string, ToolDefinition>()
  await capability.extension.factory({ registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool), on: () => {} } as unknown as ExtensionAPI)
  let sequence = 0
  async function prepare(name: string, input: Record<string, unknown>) {
    const event: ToolCallEvent = { type: 'tool_call', toolName: name, toolCallId: `call-${++sequence}`, input }
    const classification = await capability.classify(event, run.signal)
    if (!classification || 'blocked' in classification)
      throw new Error(classification?.reason ?? 'NO_CLASSIFICATION')
    return {
      classification,
      authorize: () => authorization.authorize(event, run, classification),
      revoke: () => authorization.releaseExecutionPermit(event, run),
      execute: (args = input) => tools.get(name)!.execute(event.toolCallId, args, run.signal, undefined, { model: { input: ['image'] } } as ExtensionToolContext),
    }
  }
  async function invoke(name: string, input: Record<string, unknown>) {
    const operation = await prepare(name, input)
    expect(await operation.authorize()).toBeNull()
    return operation.execute()
  }
  return { results, run, files, state, prepare, invoke, lifetime, capability, context }
}

describe('temporary result tools', () => {
  it.each([{ workspace: ssh, transport: 'streamable-http' }, { workspace: wsl, transport: 'stdio' }] as const)('reads mixed $transport results and copies only an explicitly named binary on $workspace', async ({ workspace, transport }) => {
    const f = await fixture(workspace)
    let calls = 0
    const text = `${'text🌊'.repeat(15000)}最终段`
    const mcp = createMcpTools({
      generation: 1,
      serverId: 'fixture',
      serverName: 'Test',
      workspaceTransport: transport,
      tools: [{ name: 'mixed', inputSchema: { type: 'object' } }],
      sessionResultWriter: () => f.results.writer(),
      async callTool() {
        calls++
        return {
          content: [
            { type: 'text', text },
            { type: 'image', mimeType: 'image/png', data: image.toString('base64') },
            { type: 'resource', resource: { uri: 'mcp://report', mimeType: 'application/pdf', blob: binary.toString('base64') } },
          ],
          structuredContent: { count: 3 },
          _meta: { secret: 'private' },
        }
      },
    })
    const response = await mcp.tools[0]!.execute('mixed', {}, f.run.signal, undefined, {} as never)
    expect(response.structuredContent).toMatchObject({ structuredContent: { count: 3 } })
    expect(JSON.stringify(response)).not.toContain('private')
    const preview = response.content[0]!
    if (preview.type !== 'text')
      throw new Error('MISSING_PREVIEW')
    expect(preview.text).not.toContain('最终段')
    const { toolResults: refs } = response.details as { toolResults: ToolResultReference[] }
    expect(response.structuredContent).toMatchObject({ toolResults: refs })
    expect(refs).toMatchObject([{ kind: 'image', contentIndex: 1 }, { kind: 'binary', contentIndex: 2 }, { kind: 'text' }])
    for (const ref of refs)
      expect(preview.text).toContain(ref.resultId)
    const byKind = (kind: string) => refs.find(ref => ref.kind === kind)!.resultId
    const page = await f.invoke(read, { resultId: byKind('text'), offset: text.length - 3 })
    expect(page.structuredContent).toMatchObject({ text: '最终段\nResource: mcp://report\n{"structuredContent":{"count":3}}', complete: true, nextOffset: null })
    const vision = await f.invoke(read, { resultId: byKind('image'), question: 'What is shown?' })
    expect(vision.structuredContent).toEqual(vision.content[1])
    expect(vision.content[1]).toEqual({ type: 'image', mimeType: 'image/png', data: image.toString('base64') })
    f.state.allowImage = false
    await expect(f.prepare(read, { resultId: byKind('image') })).rejects.toThrow('TOOL_OUTSIDE_ROLE_SCOPE')
    await expect(f.prepare(read, { resultId: byKind('binary') })).rejects.toThrow('TOOL_RESULT_BINARY_ONLY')
    expect(f.files.size).toBe(0)
    expect(f.state.approvals).toBe(0)
    const input = { resultId: byKind('binary'), path: 'report.pdf' }
    await f.invoke(copy, input)
    expect(f.files).toEqual(new Map([['report.pdf', binary]]))
    expect(f.state.approvals).toBe(1)
    await expect(f.prepare(copy, input)).rejects.toThrow('EEXIST')
    expect(calls).toBe(1)
  })

  it('uses role limits for copy and supports read-only continuation without arbitrary source paths', async () => {
    const f = await fixture()
    const { resultId } = f.results.saveText('sensitive')!
    const scope = new SessionToolScope(f.capability.disclosure!, { mode: 'selected', ids: ['shell'] }, 'inherit', 'workspace')
    expect(scope.denial(read)).toBeNull()
    expect(scope.denial(copy)).toBe('TOOL_OUTSIDE_ROLE_SCOPE')
    const readOnly = new SessionToolScope(f.capability.disclosure!, { mode: 'all' }, 'read_only', 'workspace')
    expect(readOnly.denial(copy)).toBe('ROLE_FILE_ACCESS_READ_ONLY')
    f.state.profile = 'read_only'
    expect((await f.invoke(read, { resultId })).structuredContent).toMatchObject({ text: 'sensitive' })
    await expect(f.prepare(copy, { resultId, path: 'out' })).rejects.toThrow('READ_ONLY_PROFILE')
    await expect(f.prepare(read, { resultId: '/desktop/secret' })).rejects.toThrow('VALIDATION_FAILED')
    await expect(f.prepare(read, { resultId: `result:${'0'.repeat(36)}` })).rejects.toThrow('TOOL_RESULT_UNAVAILABLE_OR_EXPIRED')
    const background = createToolResultCapability({ ...f.context, sessionMode: 'automation_background' }, f.results)
    expect(background.disclosure![0]!.tools.map(tool => tool.name)).toEqual([read])
    expect(f.files.size).toBe(0)
  })

  it('applies ordinary full-access policy without relaxing destination or cancellation checks', async () => {
    const f = await fixture(wsl, 'full_access')
    f.state.approve = false
    const { resultId } = f.results.saveText('原文')!
    await f.invoke(copy, { resultId, path: 'copy.txt' })
    expect(f.files.get('copy.txt')?.toString()).toBe('原文')
    expect(f.state.approvals).toBe(0)
    await expect(f.prepare(copy, { resultId, path: '/outside' })).rejects.toThrow('INVALID_PATH')
    const operation = await f.prepare(copy, { resultId, path: 'cancelled' })
    expect(await operation.authorize()).toBeNull()
    f.lifetime.abort()
    await expect(operation.execute()).rejects.toMatchObject({ name: 'AbortError' })
    expect(f.files.has('cancelled')).toBe(false)
  })

  it('preserves the trusted operation ID when cancellation races a lost write response', async () => {
    const f = await fixture()
    const { resultId } = f.results.saveText('a')!
    const operationId = 'c939fdee-b655-4567-96ff-97ea245bd44f'
    f.state.beforeWrite = () => {
      f.lifetime.abort()
      throw new LinuxWriteRecoveryError(operationId)
    }
    await expect(f.invoke(copy, { resultId, path: 'after-dispatch.txt' })).rejects.toMatchObject({ code: 'FILE_RECOVERY_REQUIRED', operationId })
  })

  it('does not expose arbitrary error text disguised as a recovery receipt', async () => {
    const f = await fixture()
    const { resultId } = f.results.saveText('a')!
    f.state.beforeWrite = () => {
      throw new Error('FILE_RECOVERY_REQUIRED: /private/fake-receipt')
    }
    await expect(f.invoke(copy, { resultId, path: 'copy.txt' })).rejects.toThrow(/^TOOL_RESULT_FAILED$/)
    expect(f.files.size).toBe(0)
  })

  it('revalidates prepared source, grant and permission before writing and never overwrites a racing file', async () => {
    const f = await fixture()
    const input = { resultId: f.results.writer()!.saveBytes(binary, 'application/pdf')!.resultId, path: 'report.pdf' }
    await expect(f.prepare(copy, { ...input, path: '../outside' })).rejects.toThrow('INVALID_PATH')
    await expect(f.prepare(copy, { ...input, path: '/not-authorized/file' })).rejects.toThrow('INVALID_PATH')
    f.state.approve = false
    const denied = await f.prepare(copy, input)
    expect(await denied.authorize()).toBe('APPROVAL_DENIED')
    await expect(denied.execute()).rejects.toThrow('TOOL_AUTHORIZATION_EXPIRED')
    f.state.approve = true
    const approved = async () => {
      const call = await f.prepare(copy, input)
      expect(await call.authorize()).toBeNull()
      return call
    }
    const swapped = await approved()
    await expect(swapped.execute({ ...input, path: 'other.pdf' })).rejects.toThrow('TOOL_AUTHORIZATION_UNAVAILABLE')
    const revoked = await approved()
    revoked.revoke()
    await expect(revoked.execute()).rejects.toThrow('TOOL_AUTHORIZATION_EXPIRED')
    const changed = await approved()
    f.state.grant = 'changed'
    expect(await changed.classification.validateBeforeExecution?.()).toMatchObject({ blocked: true, reason: 'DIRECTORY_GRANT_CHANGED' })
    await expect(changed.execute()).rejects.toThrow('DIRECTORY_GRANT_CHANGED')
    f.state.grant = 'root'
    const switched = await approved()
    f.state.profile = 'read_only'
    await expect(switched.execute()).rejects.toThrow('READ_ONLY_PROFILE')
    f.state.profile = 'workspace_write'
    const invalid = await approved()
    f.run.actorId = 'another-actor'
    await expect(invalid.execute()).rejects.toThrow('TOOL_RESULT_UNAVAILABLE_OR_EXPIRED')
    f.run.actorId = 'actor'
    expect(f.files.size).toBe(0)
    const racing = await approved()
    f.state.beforeWrite = () => {
      f.files.set('report.pdf', Buffer.from('existing'))
    }
    await expect(racing.execute()).rejects.toThrow('EEXIST')
    expect(f.files.get('report.pdf')?.toString()).toBe('existing')
    f.files.clear()
    const stale = await approved()
    f.results.revoke(input.resultId)
    await expect(stale.execute()).rejects.toThrow('TOOL_RESULT_UNAVAILABLE_OR_EXPIRED')
    expect(f.files.size).toBe(0)
  })
})
