import type { RuntimeRpcPeerContract } from '../../../../shared/runtime/rpcPeer'
import type { CapturedFileWriter } from '../../changes/CapturedFileWriter'
import type { ArtifactRecord, ArtifactRepository } from '../../storage/artifactRepository'
import type { ExtensionCapabilityContext, ExtensionInvocationScope } from '../extensionAgentHandlers'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { extensionAgentRpc } from '../../../../shared/extensions/extensionAgent'
import { ArtifactService } from '../../artifacts/ArtifactService'
import { MutationCoordinator } from '../../changes/MutationCoordinator'
import { FileResourceCoordinator } from '../../files/FileResourceCoordinator'
import { NativeFileEngine } from '../../files/NativeFileEngine'
import { BuddyDataPaths } from '../../storage/BuddyDataPaths'
import { createExtensionResourceCapabilities } from '../extensionResourceCapabilities'

const roots: string[] = []
const publications: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const dispose of publications.splice(0))
    await dispose()
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})
async function fixture(bytes = Buffer.alloc(140_000, 7), mimeType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'extension-artifact-')))
  roots.push(root)
  const records = new Map<string, ArtifactRecord>()
  const repository: ArtifactRepository = { listRecentForConversation: (id, limit) => [...records.values()].filter(record => record.conversationId === id).slice(-limit).reverse(), isPublishedOnBranch: () => false, findByCurrentPath: (conversationId, path) => [...records.values()].find(record => record.conversationId === conversationId && record.currentPath === path) ?? null, findById: id => records.get(id) ?? null, findVisibleById: id => records.get(id) ?? null, listForConversation: id => [...records.values()].filter(record => record.conversationId === id), save: (record) => {
    records.set(record.id, record)
    return record
  } }
  const paths = new BuddyDataPaths(root)
  const artifacts = new ArtifactService({ repository, paths })
  const controller = new AbortController()
  const engine = new NativeFileEngine(join(root, 'file-journal'))
  const files = new FileResourceCoordinator(engine)
  const mutations = new MutationCoordinator({ resources: files })
  publications.push(async () => {
    await artifacts.dispose()
    await mutations.dispose()
    await engine.dispose()
  })
  const writeFiles: CapturedFileWriter = (paths, write) => files.withStagingDirectory(async (stagingDirectory) => {
    const claims = await files.fileWriteClaims(paths)
    const lease = await mutations.acquire({ runId: 'run', invocationId: randomUUID(), lifetime: 'runtime', claims: [...claims, { kind: 'tree', canonicalPath: stagingDirectory }], signal: controller.signal })
    try {
      await write(input => files.writeFile(lease.invocationId, stagingDirectory, input, controller.signal))
    }
    finally {
      await lease.release()
    }
  })
  let current = true
  let released = false
  const resource = { id: randomUUID(), name: mimeType.startsWith('image/') ? 'page.png' : 'report.docx', mimeType, size: bytes.length }
  const requests: { offset: number, length: number }[] = []
  const scope: ExtensionInvocationScope = { conversationId: 'task', runId: 'run', extensionId: 'tests.office', invocationId: randomUUID(), signal: controller.signal, output: { access: 'write', artifactTarget: { kind: 'local', cwd: root, grants: [{ grantId: 'task', kind: 'workspace', root, canonicalRoot: root }], writeFiles }, images: [], imageBytes: 0, artifactIds: [] } }
  const rpc = { request: async (method: string, raw: unknown) => {
    expect(method).toBe(extensionAgentRpc.resource)
    const input = raw as { resourceId: string, offset: number, length: number }
    expect(input.length).toBeLessThanOrEqual(64 * 1024)
    if (released || input.resourceId !== resource.id)
      throw new Error('EXTENSION_RESOURCE_UNAVAILABLE')
    requests.push(input)
    return { resource, base64: bytes.subarray(input.offset, input.offset + input.length).toString('base64'), size: bytes.length, eof: input.offset + input.length >= bytes.length }
  } } as RuntimeRpcPeerContract
  const handlers = createExtensionResourceCapabilities({ rpc, artifacts }, { conversationId: 'task', branchId: 'branch', model: null, assertCurrent: () => {
    controller.signal.throwIfAborted()
    if (!current)
      throw new Error('EXTENSION_TASK_UNAVAILABLE')
  } }, scope)
  const context: ExtensionCapabilityContext = { ...scope, callNumber: 1 }
  return { handlers, scope, context, resource, requests, records, bytes, controller, paths, artifacts, rpc, revokeTask: () => current = false, release: () => released = true }
}

it('publishes the exact private bytes as an independent task output using bounded reads', async () => {
  const f = await fixture()
  const artifact = await f.handlers['artifacts.publish']({ resource: { id: f.resource.id }, name: 'final.docx' }, f.context) as { id: string }
  const record = f.records.get(artifact.id)!
  expect(record).toMatchObject({ conversationId: 'task', name: 'final.docx', sizeBytes: 140_000 })
  expect(f.scope.output!.artifactIds).toEqual([artifact.id])
  f.release()
  expect(await readFile(record.currentPath)).toEqual(f.bytes)
})

it('denies readonly tools, actions, foreign resources, unsafe names and stale tasks without publishing', async () => {
  const f = await fixture()
  const request = { resource: { id: f.resource.id } }
  f.scope.output!.access = 'read'
  await expect(f.handlers['artifacts.publish'](request, f.context)).rejects.toThrow('EXTENSION_PERMISSION_DENIED')
  f.scope.output!.access = 'write'
  await expect(f.handlers['artifacts.publish']({ resource: { id: randomUUID() } }, f.context)).rejects.toThrow('EXTENSION_RESOURCE_UNAVAILABLE')
  await expect(f.handlers['artifacts.publish']({ ...request, name: '../outside.docx' }, f.context)).rejects.toThrow()
  f.scope.action = { id: 'tests.office.action', cause: { type: 'user' } }
  await expect(f.handlers['task.scope'](null, f.context)).rejects.toThrow('EXTENSION_PERMISSION_DENIED')
  delete f.scope.action
  f.revokeTask()
  await expect(f.handlers['artifacts.publish'](request, f.context)).rejects.toThrow('EXTENSION_TASK_UNAVAILABLE')
  expect(f.records.size).toBe(0)
  expect(f.scope.output!.artifactIds).toEqual([])
})

it('keeps task scope without borrowing a host output directory or reading a resource for a denied publication', async () => {
  const f = await fixture()
  delete f.scope.output!.artifactTarget
  await expect(f.handlers['task.scope'](null, f.context)).resolves.toEqual({ taskId: 'task', branchId: 'branch', runId: 'run' })
  await expect(f.handlers['artifacts.publish']({ resource: { id: f.resource.id } }, f.context)).rejects.toThrow('EXTENSION_PERMISSION_DENIED')
  expect(f.requests).toEqual([])
  expect(f.records.size).toBe(0)
  expect(f.scope.output!.artifactIds).toEqual([])
})

it.each(['resource', 'task', 'permit', 'request'])('revokes a snapshot at the final %s check without leaving a file or an output', async (reason) => {
  const f = await fixture()
  const request = new AbortController()
  f.context.signal = AbortSignal.any([request.signal, f.scope.signal])
  let permitted = true
  f.scope.output!.artifactTarget = { kind: 'snapshot', assertCurrent: () => {
    if (!permitted)
      throw new Error('TOOL_AUTHORIZATION_EXPIRED')
  } }
  f.artifacts.onDidChange(({ kind }) => {
    if (kind !== 'file-written')
      return
    if (reason === 'task')
      f.revokeTask()
    else if (reason === 'resource')
      f.release()
    else if (reason === 'request')
      request.abort()
    else
      permitted = false
  })
  await expect(f.handlers['artifacts.publish']({ resource: { id: f.resource.id } }, f.context)).rejects.toMatchObject({ receipt: { written: 1, artifactIds: [] } })
  expect(await readdir(f.paths.conversationArtifactsDirectory('task'))).toEqual([])
  expect(f.scope.output!.artifactIds).toEqual([])
  expect(f.records.size).toBe(0)
})

it.each(['truncated', 'invalid-base64', 'different-resource', 'early-eof'])('rejects a %s chunk and removes partial private bytes', async (corruption) => {
  const f = await fixture()
  f.scope.output!.artifactTarget = { kind: 'snapshot', assertCurrent: () => {} }
  const read = f.rpc.request
  f.rpc.request = async (...args) => {
    const reply = await read(...args) as { resource: typeof f.resource, base64: string, eof: boolean }
    if ((args[1] as { offset: number }).offset !== 64 * 1024)
      return reply
    if (corruption === 'truncated')
      return { ...reply, base64: reply.base64.slice(0, -4) }
    if (corruption === 'invalid-base64')
      return { ...reply, base64: `${reply.base64}!` }
    if (corruption === 'different-resource')
      return { ...reply, resource: { ...reply.resource, name: 'changed.docx' } }
    return { ...reply, eof: true }
  }
  await expect(f.handlers['artifacts.publish']({ resource: { id: f.resource.id } }, f.context)).rejects.toMatchObject({ receipt: { written: 0, artifactIds: [] } })
  expect(await readdir(f.paths.conversationArtifactsDirectory('task'))).toEqual([])
  expect(f.records.size).toBe(0)
})

it('validates real PNG bytes before adding bounded native model images, never JSON base64', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAFElEQVR4AQEJAPb/AAD/AP//AAD/EPgD/UE7EkoAAAAASUVORK5CYII=', 'base64')
  const f = await fixture(png, 'image/png')
  delete f.scope.output!.artifactTarget
  f.scope.output!.access = 'read'
  const result = await f.handlers['results.addImage']({ resource: { id: f.resource.id } }, f.context)
  expect(result).toBeNull()
  expect(f.scope.output!.images).toMatchObject([{ type: 'image', mimeType: 'image/png' }])
  expect(Buffer.from(f.scope.output!.images[0]!.data, 'base64').subarray(0, 8)).toEqual(png.subarray(0, 8))
  expect(f.records.size).toBe(0)
  f.release()
  await expect(f.handlers['results.addImage']({ resource: { id: f.resource.id } }, f.context)).rejects.toThrow('EXTENSION_RESOURCE_UNAVAILABLE')
  expect(f.scope.output!.images).toHaveLength(1)
})

it('rejects malformed images and aborts before consuming a resource', async () => {
  const f = await fixture(Buffer.from('not a PNG'), 'image/png')
  await expect(f.handlers['results.addImage']({ resource: { id: f.resource.id } }, f.context)).rejects.toThrow()
  expect(f.scope.output!.images).toEqual([])
  const count = f.requests.length
  f.controller.abort()
  await expect(f.handlers['results.addImage']({ resource: { id: f.resource.id } }, f.context)).rejects.toThrow()
  expect(f.requests).toHaveLength(count)
})
