import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { SpaceExecutionContext } from '../../../../shared/conversation/space'
import type { BuddyExecutionProfile } from '../../../../shared/permissions/executionProfile'
import type { LinuxWorkspace } from '../../../../shared/spaces/linuxWorkspace'
import { Check } from 'typebox/value'
import { describe, expect, it } from 'vitest'
import { createApprovalAuthorizationKeys } from '../../approvals/approvalAuthorization'
import { MutationCoordinator } from '../../changes/MutationCoordinator'
import { PermissionEngine } from '../../permissions/PermissionEngine'
import { createLinuxShellCapability } from '../linuxShellCapability'

const cwd = '/home/tester/项目 1'
const user = { uid: 1000, user: 'tester', home: '/home/tester' }
const ssh = { ...user, alias: 'build', identity: '1'.repeat(64) }
const wsl = { ...user, distributionId: '4370b05d-e61f-41be-ba80-6f7ca2421e04', distributionName: 'Test' }
const input = { workdir: 'app', command: 'pwd' }
const event = { type: 'tool_call', toolName: 'lexora_host_shell', toolCallId: 'call', input } as const

const binding: SpaceExecutionContext = {
  spaceId: 'space',
  primaryDirectoryBinding: { id: 'main', revision: 1 },
  additionalDirectoryBindings: [{ id: 'extra', revision: 1 }],
}

function fixture(workspace: LinuxWorkspace, profile: BuddyExecutionProfile = 'workspace_write', context = binding) {
  const signal = new AbortController().signal
  const run = { runId: 'run', signal, flushProjectedEvents: async () => {}, onToolExecutionAuthorized: async () => {} }
  const mutations = new MutationCoordinator()
  const capability = createLinuxShellCapability({
    workspace: { environment: { ...workspace, cwd }, binding: context, shellTarget: async () => { throw new Error('Unexpected remote execution') } },
    getRunContext: () => run,
    getProfile: () => profile,
    mutations,
    assertExecutionAllowed: () => {},
  })
  return { capability, mutations, run, signal }
}

async function classify(workspace: LinuxWorkspace, parameters = input) {
  const { capability, signal } = fixture(workspace)
  const result = await capability.classify({ ...event, input: parameters }, signal)
  if (!result || 'blocked' in result)
    throw new Error('Expected a classified Linux shell command')
  return result
}

describe('non-isolated Linux workspace shell', () => {
  it.each([{ name: 'SSH', workspace: ssh }, { name: 'WSL', workspace: wsl }])('requires host approval and preserves read-only ceilings for $name', async ({ workspace }) => {
    const classification = await classify(workspace)
    expect(classification).toMatchObject({ access: 'execute', shellDialect: 'bash', executionTarget: 'workspace', executionCwd: `${cwd}/app` })
    expect(classification.shellBoundary).toBeUndefined()
    const engine = new PermissionEngine({ platform: 'win32' })
    const request = {
      ...classification,
      arguments: input,
      approvalAvailable: true,
      approvalPolicy: 'policy',
      cwd: classification.executionCwd!,
      grants: [],
      owner: { kind: 'space', id: 'space' },
      profile: 'workspace_write',
      toolName: event.toolName,
    } as const
    await expect(engine.decide(request)).resolves.toMatchObject({ type: 'ask', shell: { reason: 'sandbox-bypass', cwd: `${cwd}/app` } })
    await expect(engine.decide({ ...request, approvalAvailable: false })).resolves.toMatchObject({ type: 'deny' })
    await expect(engine.decide({ ...request, profile: 'full_access' })).resolves.toEqual({ type: 'allow' })
    await expect(engine.decide({ ...request, profile: 'read_only' })).resolves.toMatchObject({ type: 'deny', code: 'READ_ONLY_PROFILE' })
    await expect(engine.decide({ ...request, profile: 'full_access', fileAccessLimit: 'read_only' })).resolves.toMatchObject({ type: 'deny', code: 'READ_ONLY_PROFILE' })
  })

  it('binds an SSH approval to the verified target, initial directory and full input', async () => {
    const { approval } = await classify(ssh)
    expect(approval?.summary).toContain('SSH (tester@build, UID 1000) outside the sandbox')
    expect(approval?.reuse?.source).toContain(cwd)
    for (const workspace of [wsl, { ...ssh, identity: '2'.repeat(64) }, { ...ssh, alias: 'other' }, { ...ssh, uid: 1001 }])
      expect((await classify(workspace)).approval?.reuse?.source).not.toEqual(approval?.reuse?.source)
    for (const changed of [{ ...input, command: 'ls' }, { ...input, workdir: '.' }])
      expect((await classify(ssh, changed)).approval?.reuse?.operation).not.toEqual(approval?.reuse?.operation)
  })

  it.each([ssh, wsl])('binds arbitrary initial directories to the actual shell approval without guessing access', async (workspace) => {
    const sibling = await classify(workspace, { ...input, workdir: '../other' })
    const absolute = await classify(workspace, { ...input, workdir: '/media/arbitrary path' })
    expect(sibling.executionCwd).toBe('/home/tester/other')
    expect(absolute.executionCwd).toBe('/media/arbitrary path')
    expect(absolute.approval?.reuse?.source).not.toEqual(sibling.approval?.reuse?.source)
    const { capability, signal } = fixture(workspace)
    expect(await capability.classify({ ...event, input: { ...input, workdir: '/bad\0path' } }, signal)).toEqual({ blocked: true, reason: 'INVALID_PATH' })
  })

  it.each([ssh, wsl])('rejects reusing shell approval for the same path after changing space or directory grants', async (workspace) => {
    async function keys(context: SpaceExecutionContext) {
      const { capability, signal, run } = fixture(workspace, 'workspace_write', context)
      const result = await capability.classify(event, signal)
      if (!result || 'blocked' in result || !result.approval?.reuse)
        throw new Error('Expected scoped shell approval')
      return createApprovalAuthorizationKeys({
        ...event,
        arguments: input,
        kind: 'shell',
        cwd,
        runId: run.runId,
        signal,
        summary: 'Bash',
        reuse: result.approval.reuse,
      })
    }
    const original = await keys(binding)
    expect(await keys(structuredClone(binding))).toEqual(original)
    for (const change of [
      { spaceId: 'other' },
      { primaryDirectoryBinding: { id: 'main', revision: 2 } },
      { additionalDirectoryBindings: [{ id: 'extra', revision: 2 }] },
      { additionalDirectoryBindings: [] },
    ]) {
      const next = await keys({ ...binding, ...change })
      expect(next.source).not.toBe(original.source)
      expect(next.operation).not.toBe(original.operation)
    }
  })

  it('blocks a stale direct host-shell invocation in read-only mode, without resolving a target', async () => {
    const { capability, mutations, run, signal } = fixture(ssh, 'read_only')
    expect(capability.disclosure?.[0]?.available?.({ model: undefined }, event.toolName)).toBe(false)
    const tools: ToolDefinition[] = []
    await capability.extension.factory({ registerTool: (tool: ToolDefinition) => tools.push(tool) } as never)
    expect(tools.map(tool => tool.name)).toEqual([event.toolName])
    const tool = tools[0]!
    expect(Check(tool.parameters, { ...input, readOnly: true })).toBe(false)
    const lease = await mutations.acquire({ runId: run.runId, invocationId: 'invocation', claims: [{ kind: 'host' }], coordination: 'observe', lifetime: 'external', signal })
    try {
      await expect(mutations.withInvocation(lease, () => tool.execute('call', input, signal, undefined, {} as never))).rejects.toThrow('READ_ONLY_PROFILE')
    }
    finally {
      await lease.release()
    }
  })
})
