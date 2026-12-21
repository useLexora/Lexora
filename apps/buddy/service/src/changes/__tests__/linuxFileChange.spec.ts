import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { LinuxWorkspace } from '../../../../shared/spaces/linuxWorkspace'
import type { BuddyExtensionRunContext } from '../../agent/extensions/BuddyExtensionRunContext'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { linuxWorkspaceKey } from '../../../../shared/spaces/linuxWorkspace'
import { createMutationToolWrapper } from '../../agent/extensions/changeCaptureExtension'
import { createLinuxFileExtension } from '../../agent/extensions/linuxFileExtension'
import { NativeFileEngine } from '../../files/NativeFileEngine'
import { PermissionEngine } from '../../permissions/PermissionEngine'
import { ToolAuthorizationService } from '../../permissions/ToolAuthorizationService'
import { mutateLinuxText } from '../../spaces/linuxFileMutation'
import { createExecutionStorageFixture } from '../../storage/__tests__/executionFixture'
import { BuddyDataPaths } from '../../storage/BuddyDataPaths'
import { ChangeCaptureService } from '../ChangeCaptureService'
import { createChangeSetRepository } from '../changeSetRepository'
import { MutationCoordinator } from '../MutationCoordinator'
import { createMutationEvidenceRepository } from '../mutationEvidenceRepository'
import { createMutationRepository } from '../mutationRepository'

const account = { home: '/home/dev', user: 'dev', uid: 1000 }
const ssh = { ...account, alias: 'build', identity: 'a'.repeat(64) }
const wsl = { ...account, distributionName: 'Test', distributionId: randomUUID() }
function unexpected(): never {
  throw new Error('UNEXPECTED_HOST_ACCESS')
}

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'linux-changes-')))
  const remote = join(root, 'remote')
  await mkdir(remote)
  const engine = new NativeFileEngine(join(root, 'journal'))
  const { database } = createExecutionStorageFixture()
  const repository = createChangeSetRepository(database)
  const changes = new ChangeCaptureService({ paths: new BuddyDataPaths(join(root, 'data')), repository })
  const mutations = new MutationCoordinator({ repository: createMutationRepository(database), resources: { acquire: unexpected, release: unexpected, reconcile: unexpected } })
  onTestFinished(async () => {
    await mutations.dispose()
    await changes.dispose()
    database.close()
    await engine.dispose()
    await rm(root, { recursive: true, force: true })
  })

  async function session(workspace: LinuxWorkspace = ssh, directoryId = 'project', revision = 1) {
    const key = JSON.stringify([directoryId, revision])
    await engine.register(key, remote)
    const cwd = '/project'
    const environment = { ...workspace, cwd }
    const binding = { spaceId: 'space', primaryDirectoryBinding: { id: directoryId, revision }, additionalDirectoryBindings: [] }
    const run: BuddyExtensionRunContext = { runId: 'root', signal: new AbortController().signal, flushProjectedEvents: async () => {}, onToolExecutionAuthorized: async () => {} }
    const authorization = new ToolAuthorizationService({
      cwd,
      engine: new PermissionEngine({ platform: 'linux', classifyPath: async ({ path }) => ({
        requestedPath: posix.resolve(cwd, path),
        canonicalPath: posix.resolve(cwd, path),
        grantId: directoryId,
        grantRoot: cwd,
        isDirectory: false,
        isFile: true,
        zone: 'workspace',
      }) }),
      approvalAvailable: false,
      approvalPolicy: 'policy',
      approvalService: { request: unexpected },
      executionProfile: 'workspace_write',
      getGrants: () => [],
      owner: { kind: 'space', id: binding.spaceId },
    })
    const wrap = createMutationToolWrapper({
      cwd: root,
      conversationId: 'conversation',
      linuxWorkspace: { environment, binding },
      authorization,
      mutations,
      changes,
      getRunContext: () => run,
      getGrants: unexpected,
      getWorkspaceGrants: unexpected,
      classify: async () => ({}),
      mutationEffect: () => ({ kind: 'linux-file' }),
      workspaceMutationTools: [],
    })
    const apply = (path: string, content: string | ((text: string) => string), signal?: AbortSignal) => mutateLinuxText({
      root: key,
      engine,
      target: { spaceId: binding.spaceId, directoryId, revision, path, expected: { root: cwd, workspace, binding } },
      content,
      signal,
      assertCurrent: () => {},
      authorize: async () => {},
      directoryExists: unexpected,
      changed: () => {},
    })
    const extension = createLinuxFileExtension({ write: apply, edit: apply, textPage: unexpected, list: unexpected, find: unexpected, grep: unexpected })
    const tools = new Map<string, ToolDefinition['execute']>()
    const registerTool: ExtensionAPI['registerTool'] = (tool) => {
      tools.set(tool.name, wrap(tool).execute as ToolDefinition['execute'])
    }
    await extension.factory({ registerTool } as ExtensionAPI)
    const execute = (name: string, input: object, signal?: AbortSignal) => tools.get(name)!('same-call-id', input, signal, undefined, {} as ExtensionToolContext)
    return {
      write: (path: string, content: string, signal?: AbortSignal) => execute('write', { path, content }, signal),
      edit: (path: string, oldText: string, newText: string) => execute('edit', { path, edits: [{ oldText, newText }] }),
    }
  }
  return { root, remote, engine, session, mutations, captures: () => repository.listCaptures('root'), detail: () => changes.getForRuns(['root']), changes }
}

describe('linux file change ownership', () => {
  it('captures only the leased native text and confirmed versions, without a host path or a recoverable original', async () => {
    const f = await fixture()
    await writeFile(join(f.root, 'note.md'), 'desktop')
    await writeFile(join(f.remote, 'note.md'), 'original')
    const session = await f.session()
    await session.edit('note.md', 'original', 'intermediate')
    await session.write('note.md', 'password=hidden')
    await session.write('.env', 'private')
    await session.write('empty', '')
    await session.write('large', 'x'.repeat(1024 * 1024 + 1))
    await session.write('expanded', 'token=x\n'.repeat(70_000))
    await f.changes.finalizeRun('root')
    await f.changes.packChangeSet('root')
    expect(await f.detail()).toMatchObject({
      coverage: 'complete',
      files: [
        { path: 'note.md', changeType: 'modified', beforeText: 'original', afterText: 'password=[redacted]', redacted: true, source: { runId: 'root', actorId: 'default', invocationIds: [expect.any(String), expect.any(String)] } },
        { path: '.env', preview: 'sensitive', beforeText: null, afterText: null },
        { path: 'empty', changeType: 'created', afterSizeBytes: 0, afterText: '' },
        { path: 'large', preview: 'oversized', beforeText: null, afterText: null },
        { path: 'expanded', preview: 'oversized', redacted: true, beforeText: null, afterText: null },
      ],
    })
    expect(f.captures().every(row => row.canonicalPath === null && row.directoryGrantId?.startsWith('linux:'))).toBe(true)
    expect(f.captures()[2]?.after?.snapshotPath).toBeNull()
    expect(await readFile(join(f.root, 'note.md'), 'utf8')).toBe('desktop')
    expect(await readFile(join(f.remote, 'note.md'), 'utf8')).toBe('password=hidden')
  })

  it('separates continuous identical paths by SSH identity, WSL distribution and directory authorization', async () => {
    const f = await fixture()
    const sessions = [await f.session(), await f.session({ ...ssh, identity: 'b'.repeat(64) }), await f.session(wsl), await f.session({ ...wsl, distributionId: randomUUID() }), await f.session(wsl, 'extra'), await f.session(wsl, 'extra', 2)]
    for (const [index, session] of sessions.entries())
      await session.write('same.txt', String(index))
    expect(new Set(f.captures().map(row => row.directoryGrantId)).size).toBe(sessions.length)
    expect((await f.detail()).files.map(file => file.afterText)).toEqual(['0', '1', '2', '3', '4', '5'])
  })

  it('keeps confirmed writes on late cancellation but never guesses the result of a lost receipt', async () => {
    const f = await fixture()
    const session = await f.session()
    await writeFile(join(f.remote, 'note'), 'before')
    const cancel = new AbortController()
    const mutate = f.engine.mutate.bind(f.engine)
    vi.spyOn(f.engine, 'mutate').mockImplementationOnce(async (request) => {
      const result = await mutate(request)
      cancel.abort(new Error('CANCELLED'))
      return result
    }).mockImplementationOnce(async (request) => {
      await mutate(request)
      throw new Error('FILE_ENGINE_INTERRUPTED')
    })
    await expect(session.write('note', 'confirmed', cancel.signal)).rejects.toThrow('CANCELLED')
    await expect(session.write('note', 'unknown')).rejects.toThrow('FILE_ENGINE_INTERRUPTED')
    expect(await f.detail()).toMatchObject({ coverage: 'partial', coverageReasons: ['interrupted'], files: [{ beforeText: 'before', afterText: 'confirmed' }] })
    expect(await readFile(join(f.remote, 'note'), 'utf8')).toBe('unknown')
    expect(await f.engine.leases()).toEqual([])
    expect(f.mutations.getRunState('root')).toEqual({ active: 0, pending: 0, hazards: [] })
  })

  it('keeps concurrent tool calls isolated even when the provider reuses the call ID', async () => {
    const f = await fixture()
    const first = await f.session(ssh)
    const second = await f.session(wsl)
    await writeFile(join(f.remote, 'a'), 'original A')
    await writeFile(join(f.remote, 'b'), 'original B')
    const gate = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    const mutate = f.engine.mutate.bind(f.engine)
    vi.spyOn(f.engine, 'mutate').mockImplementationOnce(async (request) => {
      entered.resolve()
      await gate.promise
      return mutate(request)
    })
    const pending = first.write('a', 'new A')
    try {
      await entered.promise
      await second.write('b', 'new B')
      expect(f.mutations.getRunState('root').active).toBe(1)
    }
    finally {
      gate.resolve()
      await pending
    }
    expect(await f.detail()).toMatchObject({ coverage: 'complete', files: [
      { path: 'a', beforeText: 'original A', afterText: 'new A' },
      { path: 'b', beforeText: 'original B', afterText: 'new B' },
    ] })
  })

  it('settles interrupted runtime ownership without feeding Linux leases into host file recovery', async () => {
    const { database } = createExecutionStorageFixture()
    const repository = createMutationRepository(database)
    repository.createLease({ runId: 'root', invocationId: 'interrupted', segmentId: 'segment', lifetime: 'runtime', claims: [] })
    const mutations = new MutationCoordinator({
      repository,
      evidence: createMutationEvidenceRepository(database),
      resources: { acquire: unexpected, release: unexpected, reconcile: async (hazards) => { expect(hazards).toEqual([]) } },
    })
    try {
      await mutations.initialize()
      await mutations.waitForSettlements()
      expect(repository.listUnreleased()).toEqual([])
      expect(mutations.getHazards()).toEqual([])
    }
    finally {
      await mutations.dispose()
      database.close()
    }
  })

  it('limits untracked shell overlap to the same Linux target', async () => {
    const f = await fixture()
    const shell = await f.mutations.acquire({ invocationId: 'shell', runId: 'root', lifetime: 'external', coordination: 'observe', captureBoundary: true, claims: [], linuxTarget: linuxWorkspaceKey(ssh), signal: new AbortController().signal })
    try {
      await (await f.session(wsl)).write('other.txt', 'unrelated')
      expect((await f.detail()).coverage).toBe('complete')
      await (await f.session(ssh)).write('same.txt', 'concurrent')
      expect(await f.detail()).toMatchObject({ coverage: 'partial', coverageReasons: ['untracked'] })
    }
    finally { await shell.release() }
  })
})
