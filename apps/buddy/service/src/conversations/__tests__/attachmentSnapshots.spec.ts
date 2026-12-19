import type { ExtensionAPI, ExtensionToolContext, ToolCallEvent, ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { BuddyExecutionProfile } from '../../../../shared/permissions/executionProfile'
import type { LinuxWorkspace } from '../../../../shared/spaces/linuxWorkspace'
import { Buffer } from 'node:buffer'
import { createHash, Hash, randomUUID } from 'node:crypto'
import { link, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { strToU8, zipSync } from 'fflate'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as boundedFile from '../../../../platform/filesystem/boundedFile'
import { createBuddyUserContent, readBuddyUserMessageContent } from '../../../../shared/conversation/buddyUserContent'
import { createBuddyInputReference } from '../../agent/context/BuddyInputReference'
import { AttachmentService } from '../../attachments/AttachmentService'
import { AttachmentToolWorkspace } from '../../attachments/AttachmentToolWorkspace'
import { bindDesktopReference } from '../../attachments/desktopReference'
import { inspectLocalResource } from '../../attachments/localResource'
import { PermissionEngine } from '../../permissions/PermissionEngine'
import { ToolAuthorizationService } from '../../permissions/ToolAuthorizationService'
import { createAttachmentRepository } from '../../storage/attachmentRepository'
import { BuddyDataPaths } from '../../storage/BuddyDataPaths'
import { createConversationHistoryStore } from '../../storage/conversationHistoryRepository'
import { createConversationRepository } from '../../storage/conversationRepository'
import { createConversationTreeRepository } from '../../storage/conversationTreeRepository'
import { openBuddyDatabase, openBuddyMigrationCandidate } from '../../storage/database'
import { createExecutionRepository } from '../../storage/executionRepository'
import { createExecutionWorkRepository } from '../../storage/executionWorkRepository'
import { createExtensionReferenceRepository } from '../../storage/extensionReferenceRepository'
import { createRunRepository } from '../../storage/runRepository'
import { createArchiveTool } from '../referenceArchive'
import { ReferenceSnapshotAccess } from '../ReferenceSnapshotAccess'
import { createReferenceSnapshotCapability } from '../referenceSnapshotExtension'
import { REFERENCE_TOOLS } from '../referenceSnapshotToolContract'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0))
    await cleanup()
})

async function fixture(persistent = false) {
  const root = await mkdtemp(join(tmpdir(), 'saved-text-attachments-'))
  const database = (persistent ? openBuddyMigrationCandidate : openBuddyDatabase)({ databasePath: ':memory:' })
  if (persistent)
    database.exec(`UPDATE storage_profile SET authority = 'sqlite', migration_state = 'ready'`)
  const conversations = createConversationRepository(database)
  const repository = createAttachmentRepository(database)
  let directBytes = 0
  const attachments = new AttachmentService({
    paths: new BuddyDataPaths(root),
    repository,
    readFile: async (path: string) => {
      const bytes = await readFile(path)
      directBytes += bytes.length
      return bytes
    },
  })
  const references = createExtensionReferenceRepository(database, createConversationHistoryStore(database).lineage)
  const executions = createExecutionRepository(database)
  const publications = createConversationTreeRepository(database)
  const controller = new AbortController()
  let currentRunId: string | undefined
  let sequence = 0
  cleanups.push(async () => {
    await attachments.dispose()
    database.close()
    await rm(root, { recursive: true, force: true })
  })
  for (const id of ['task', 'other'])
    conversations.create({ id, branchId: `${id}-branch`, title: id, spaceId: null, approvalPolicy: 'policy', executionProfile: 'read_only', createdAt: '2026-10-24T00:00:00.000Z' })
  async function input(text: string | Buffer, options: { conversationId?: string, branchId?: string, mimeType?: string, name?: string, resourceId?: string } = {}) {
    const conversationId = options.conversationId ?? 'task'
    const branchId = options.branchId ?? `${conversationId}-branch`
    const id = `message-${++sequence}`
    const resourceId = options.resourceId ?? `resource-${sequence}`
    const draftId = `draft-${sequence}`
    const createdAt = new Date(Date.UTC(2026, 9, 24, 0, 0, sequence)).toISOString()
    const [upload] = await attachments.registerUploads(draftId, [{ name: options.name ?? 'input.txt', mimeType: options.mimeType ?? 'text/plain', bytes: Buffer.from(text) }])
    const prepared = await attachments.prepareMessageAttachments({ attachmentIds: [upload!.id], conversationId, draftId, messageId: id })
    const binding = prepared.bindings[0]!
    const message = conversations.createMessage({ id, conversationId, branchId, runId: null, role: 'user', createdAt, content: { userContent: { ...createBuddyUserContent('Read this attachment'), panelResourceIds: [resourceId] }, resourceSnapshots: [{ resourceId, attachmentId: binding.id }] } })
    database.prepare('UPDATE attachments SET draft_id = NULL, message_id = ?, stored_path = ? WHERE id = ?').run(id, binding.storedPath, binding.id)
    await prepared.commit()
    return { message, resourceId, record: repository.findById(binding.id)! }
  }
  async function desktop(name: string, bytes: string | Buffer) {
    const path = join(root, name)
    await writeFile(path, bytes)
    const bound = await bindDesktopReference(await inspectLocalResource(path))
    const id = `message-${++sequence}`
    const resourceId = `resource-${sequence}`
    const createdAt = new Date(Date.UTC(2026, 9, 24, 0, 0, sequence)).toISOString()
    const message = conversations.createMessage({ id, conversationId: 'task', branchId: 'task-branch', runId: null, role: 'user', createdAt, content: { userContent: { ...createBuddyUserContent('Inspect'), panelResourceIds: [resourceId] }, resourceSnapshots: [{ resourceId, ...bound }] } })
    return { message, resourceId, path }
  }
  function run(input: { message: { id: string, conversationId: string, branchId: string, createdAt: string } }, activate = true, parentRunId?: string) {
    const id = `run-${++sequence}`
    createRunRepository(database).create({ id, conversationId: input.message.conversationId, branchId: input.message.branchId, triggeringMessageId: input.message.id, provider: 'fixture', model: 'fixture', purpose: 'chat', status: 'running', piSessionFile: null, approvalPolicy: 'policy', executionProfile: 'read_only', startedAt: input.message.createdAt, ...parentRunId ? { parentRunId, rootRunId: parentRunId, executionKind: 'npc_child' } : {} })
    if (activate)
      currentRunId = id
    return id
  }
  function access(service: Pick<AttachmentService, 'getInputMetadata' | 'readText'> = attachments) {
    return new ReferenceSnapshotAccess({ conversationId: 'task', getRunId: () => currentRunId, references, executions, attachments: service, signal: controller.signal })
  }
  return { directBytes: () => directBytes, root, database, conversations, attachments, references, executions, publications, controller, input, desktop, run, access, getRunId: () => currentRunId }
}

function identity(input: { message: { id: string }, resourceId: string }) {
  return { sourceMessageId: input.message.id, referenceId: input.resourceId, kind: 'attachment' as const }
}

const account = { uid: 1000, user: 'test', home: '/home/test' }
const ssh = { ...account, alias: 'test', identity: 'a'.repeat(64) }
const wsl = { ...account, distributionId: '968a803c-2525-4314-b6c6-dcdb97c07600', distributionName: 'Test' }
const pdf = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.from([0, 255, 128, 65])])
const pdfOptions = { name: 'binary.pdf', mimeType: 'application/pdf' }

async function linuxTools(f: Awaited<ReturnType<typeof fixture>>, linuxWorkspace: LinuxWorkspace = ssh) {
  const run = { runId: f.getRunId()!, signal: f.controller.signal, flushProjectedEvents: async () => {}, onToolExecutionAuthorized: async () => {} }
  const files = new Map<string, Buffer>()
  const state = { profile: 'workspace_write' as BuddyExecutionProfile, approve: false, grantId: 'primary', afterRead: () => {} }
  const targets: string[] = []
  const streamed: number[] = []
  const classify = async (path: string) => {
    targets.push(path)
    const canonicalPath = posix.resolve('/work', path)
    if (!canonicalPath.startsWith('/work/'))
      throw new Error('INVALID_PATH')
    return { requestedPath: path, canonicalPath, grantId: state.grantId, grantRoot: '/work', zone: 'workspace' as const, isFile: files.has(canonicalPath), isDirectory: false }
  }
  const authorization = new ToolAuthorizationService({
    engine: new PermissionEngine({ platform: 'linux', classifyPath: ({ path }) => classify(path) }),
    approvalService: { request: async () => ({ approvalId: 'copy', decision: state.approve ? 'approved_once' : 'denied' }) },
    approvalAvailable: true,
    approvalPolicy: 'policy',
    executionProfile: state.profile,
    cwd: '/work',
    owner: { kind: 'space', id: 'workspace' },
    getGrants: () => [],
  })
  const capability = createReferenceSnapshotCapability({
    conversationId: 'task',
    getRunId: f.getRunId,
    signal: run.signal,
    references: f.references,
    executions: f.executions,
    attachments: {
      getInputMetadata: (...args) => f.attachments.getInputMetadata(...args),
      readText: (...args) => f.attachments.readText(...args),
      async prepareSnapshotDelivery(...args) {
        const delivery = await f.attachments.prepareSnapshotDelivery(...args)
        return {
          sha256: delivery.sha256,
          async read(signal) {
            const bytes = await delivery.read(signal)
            state.afterRead()
            return bytes
          },
        }
      },
      async readSnapshotBytes(...args) {
        const bytes = await f.attachments.readSnapshotBytes(...args)
        state.afterRead()
        return bytes
      },
    },
    linuxWorkspace,
    linuxSessionWorkspace: {
      classify,
      async bytes(path) { return files.get(path)! },
      async writeStream(path, source) {
        const data: Buffer[] = []
        for await (const block of source.chunks) {
          streamed.push(block.byteLength)
          data.push(Buffer.from(block))
          state.afterRead()
        }
        source.assertCurrent?.()
        const bytes = Buffer.concat(data)
        if (bytes.byteLength !== source.size || createHash('sha256').update(bytes).digest('hex') !== source.sha256)
          throw new Error('FILE_CHANGED')
        if (files.has(path))
          throw new Error('EEXIST')
        files.set(path, bytes)
      },
      async writeBytes(path, bytes) {
        targets.push(path)
        if (files.has(path))
          throw new Error('EEXIST')
        files.set(path, Buffer.from(bytes))
      },
    },
    get executionProfile() { return state.profile },
    assertExecutionPermit(toolCallId, toolName, input) {
      const permit = authorization.getExecutionPermit({ toolCallId, toolName, input }, run)
      if (!permit || !authorization.isPermitCurrent(permit, run))
        throw new Error('TOOL_AUTHORIZATION_EXPIRED')
    },
  })
  const tools = new Map<string, ToolDefinition>()
  await capability.extension.factory({ registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool), on: () => {} } as unknown as ExtensionAPI)
  let sequence = 0
  const prepare = async (input: Record<string, unknown>, name: string = REFERENCE_TOOLS.materialize.name) => {
    const event: ToolCallEvent = { type: 'tool_call', toolName: name, input, toolCallId: `call-${++sequence}` }
    const classification = await capability.classify(event, run.signal)
    if (!classification || 'blocked' in classification)
      throw new Error(classification?.reason ?? 'UNAVAILABLE')
    return {
      classification,
      authorize: () => authorization.authorize(event, run, classification),
      revoke: () => authorization.releaseExecutionPermit(event, run),
      execute: (args = input) => tools.get(name)!.execute(event.toolCallId, args, run.signal, undefined, {} as ExtensionToolContext),
    }
  }
  return { files, targets, state, prepare, streamed }
}

function copyInput(input: Parameters<typeof identity>[0]) {
  return { sourceMessageId: input.message.id, referenceId: input.resourceId, path: 'copy.pdf' }
}

describe('version-bound desktop attachments', () => {
  it.each([ssh, wsl])('reads text and ZIP members from Core without exposing the source or uploading', async (workspace) => {
    const f = await fixture(true)
    const text = await f.desktop('notes.txt', `abc😀${'语'.repeat(500_000)}end`)
    f.run(text)
    const zip = await f.desktop('guide.zip', Buffer.from(zipSync({ 'deploy.md': strToU8('deploy here') })))
    f.run(zip)
    const { prepare, files, targets, state, streamed } = await linuxTools(f, workspace)
    state.profile = 'read_only'
    const query = async (name: string, args: Record<string, unknown>) => {
      const call = await prepare(args, name)
      expect(call.classification).toEqual({ access: 'read', paths: [] })
      const output = await call.execute()
      const result = output.content.find(item => item.type === 'text')!.text
      expect(result).not.toContain(f.root)
      expect(result).not.toContain('desktopVersion')
      return JSON.parse(result)
    }
    expect(await query(REFERENCE_TOOLS.list.name, {})).toMatchObject({ total: 2, items: [{ ...identity(zip), sourceKind: 'desktop' }, { ...identity(text), textReadable: true }] })
    expect(f.access().list({}).total).toBe(0)
    const read = (offset: number, limit = 4) => query(REFERENCE_TOOLS.read.name, { ...identity(text), offset, limit })
    expect(await read(0)).toMatchObject({ text: 'abc', nextOffset: 3, complete: false })
    await expect(read(4)).rejects.toThrow('TEXT_READ_OFFSET_INSIDE_SURROGATE_PAIR')
    expect(await read(3)).toMatchObject({ text: '😀语语', nextOffset: 7 })
    await expect(read(500_005)).rejects.toThrow('READ_SEEK_LIMIT')
    expect(await read(500_005)).toMatchObject({ text: 'end', nextOffset: null, complete: true })
    const archive = { sourceMessageId: zip.message.id, referenceId: zip.resourceId }
    expect(await query(REFERENCE_TOOLS.archive.name, { ...archive, operation: 'list' })).toMatchObject({ items: [{ name: 'deploy.md' }] })
    expect(await query(REFERENCE_TOOLS.archive.name, { ...archive, operation: 'read', memberId: 'entry-0' })).toMatchObject({ text: 'deploy here' })
    await expect(prepare(copyInput(zip))).rejects.toThrow('READ_ONLY_PROFILE')
    await rm(zip.path)
    await expect(query(REFERENCE_TOOLS.archive.name, { ...archive, operation: 'list' })).rejects.toThrow('ATTACHMENT_NOT_FOUND')
    expect(streamed).toEqual([])
    expect(files.size).toBe(0)
    expect(targets).toEqual([])
    expect(f.directBytes()).toBe(0)
  })

  it.each(['changed', 'missing', 'hardlink', 'symlink'])('refuses %s desktop files without returning OS paths', async (change) => {
    const f = await fixture()
    const source = await f.desktop('text.txt', 'original')
    f.run(source)
    const { prepare } = await linuxTools(f)
    const call = await prepare(identity(source), REFERENCE_TOOLS.read.name)
    const other = join(f.root, 'other.txt')
    if (change === 'hardlink') {
      await link(source.path, other)
    }
    else {
      await rm(source.path)
      if (change === 'changed')
        await writeFile(source.path, 'replaced')
      if (change === 'symlink') {
        await writeFile(other, 'replaced')
        await symlink(other, source.path)
      }
    }
    await expect(call.execute()).rejects.toThrow(/^REFERENCE_FILE_UNAVAILABLE$/)
  })

  it.each([ssh, wsl])('binds a delivery permit to the selected bytes, not to a path supplied by the model', async (workspace) => {
    const f = await fixture()
    const bytes = Buffer.alloc(2 * 1024 * 1024 + 33, 0x71)
    const source = await f.desktop('raw.dat', bytes)
    f.run(source)
    const { prepare, files, streamed, state } = await linuxTools(f, workspace)
    const args = copyInput(source)
    await expect(prepare({ ...args, sourcePath: source.path })).rejects.toThrow('VALIDATION_FAILED')
    expect(await (await prepare(args)).authorize()).toBe('APPROVAL_DENIED')
    expect(streamed).toEqual([])
    state.approve = true
    const copy = await prepare(args)
    expect(copy.classification).toMatchObject({ forceAsk: true, access: 'write', approval: { reuse: { operation: expect.arrayContaining([createHash('sha256').update(bytes).digest('hex')]) } } })
    expect(await copy.authorize()).toBeNull()
    expect(streamed).toEqual([])
    const result = await copy.execute()
    expect(streamed).toEqual([1048576, 1048576, 33])
    expect(files.get('/work/copy.pdf')?.equals(bytes)).toBe(true)
    expect(JSON.stringify([copy.classification, result])).not.toContain(f.root)
    await expect(prepare(args)).rejects.toThrow('EEXIST')
    const second = await prepare({ ...args, path: 'second.pdf' })
    expect(await second.authorize()).toBeNull()
    await rm(source.path)
    await writeFile(source.path, bytes)
    await expect(second.execute()).rejects.toThrow('ATTACHMENT_INVALID')
    expect(files.size).toBe(1)
  })

  it('restricts isolated children to explicitly selected messages and checks again before publication', async () => {
    const f = await fixture(true)
    const hidden = await f.desktop('hidden.txt', 'private')
    f.run(hidden)
    const selected = await f.desktop('selected.txt', 'shared')
    const parent = f.run(selected)
    const child = f.run(selected, true, parent)
    const { prepare, files, state } = await linuxTools(f)
    await expect(prepare(identity(selected), REFERENCE_TOOLS.read.name)).rejects.toThrow('REFERENCE_NOT_AUTHORIZED')
    const material = f.publications.listPublications('task', 'task-branch').find(item => item.kind === 'message' && item.messageId === selected.message.id)!
    const work = createExecutionWorkRepository(f.database)
    work.configure(child, { contextMode: 'isolated', contextSourceIds: [material.sourceId] })
    f.database.prepare('UPDATE run_public_snapshots SET public_sequence = ? WHERE run_id = ?').run(f.publications.getPublicSnapshot(parent), child)
    await expect(prepare(copyInput(hidden))).rejects.toThrow('REFERENCE_NOT_AUTHORIZED')
    const read = await (await prepare(identity(selected), REFERENCE_TOOLS.read.name)).execute()
    expect(JSON.stringify(read)).toContain('shared')
    state.approve = true
    const copy = await prepare(copyInput(selected))
    expect(await copy.authorize()).toBeNull()
    state.afterRead = () => work.configure(child, { contextMode: 'isolated', contextSourceIds: [] })
    await expect(copy.execute()).rejects.toThrow('REFERENCE_NOT_AUTHORIZED')
    expect(files.size).toBe(0)
  })
})

describe('read-only saved ZIP access', () => {
  const archive = Buffer.from(zipSync({ 'docs/前端 启动.md': strToU8('abc😀tail'), 'settings.xml': [strToU8('<ok/>'), { level: 0 }], 'image.png': new Uint8Array(3000000) }))
  const metadata = { mimeType: 'application/zip', name: 'guide.zip' }
  it.each([ssh, wsl])('reads only a requested validated member without touching the Linux workspace', async (target) => {
    const f = await fixture(true)
    const source = await f.input(archive, metadata)
    f.run(source)
    const updates = vi.spyOn(Hash.prototype, 'update')
    const { prepare, files, targets, state } = await linuxTools(f, target)
    state.profile = 'read_only'
    const identity = { sourceMessageId: source.message.id, referenceId: source.resourceId }
    const call = async (args: Record<string, unknown>) => {
      const operation = await prepare({ ...identity, ...args }, REFERENCE_TOOLS.archive.name)
      expect(operation.classification).toMatchObject({ access: 'read', paths: [] })
      const result = await operation.execute()
      const text = result.content.find(item => item.type === 'text')!.text
      expect(text).not.toContain(f.root)
      return JSON.parse(text)
    }
    const page = await call({ operation: 'list', limit: 1 })
    expect(page).toMatchObject({ total: 3, nextOffset: 1, items: [{ name: 'docs/前端 启动.md', memberId: 'entry-0' }] })
    expect(await call({ operation: 'list', offset: 1 })).toMatchObject({ nextOffset: null, items: [{ name: 'settings.xml' }, { name: 'image.png', skip: 'non_text' }] })
    expect(await call({ operation: 'read', memberId: 'entry-0', limit: 4 })).toMatchObject({ text: 'abc', nextOffset: 3, complete: false })
    expect(await call({ operation: 'read', memberId: 'entry-0', offset: 3 })).toMatchObject({ text: '😀tail', nextOffset: null, complete: true })
    expect(await call({ operation: 'read', memberId: 'entry-1' })).toMatchObject({ text: '<ok/>' })
    await expect(call({ operation: 'read', memberId: 'entry-2' })).rejects.toThrow('ZIP_NOT_TEXT_MEMBER')
    await expect(call({ operation: 'read', memberId: 'entry-0', offset: 4 })).rejects.toThrow('TEXT_READ_OFFSET_INSIDE_SURROGATE_PAIR')
    await expect(call({ operation: 'list', path: '/tmp/guide.zip' })).rejects.toThrow('VALIDATION_FAILED')
    expect(updates.mock.calls.some(([chunk]) => Buffer.byteLength(chunk) === archive.length)).toBe(false)
    state.afterRead = () => f.database.prepare('DELETE FROM messages WHERE id = ?').run(source.message.id)
    await expect(call({ operation: 'list' })).rejects.toThrow('REFERENCE_NOT_AUTHORIZED')
    expect(targets).toEqual([])
    expect(files.size).toBe(0)
  })

  it('resumes literal search at the next match, reporting skipped material and exact UTF-16 positions', async () => {
    const f = await fixture()
    const fact = `[.*]${randomUUID()}`
    const body = `😀${fact} middle ${fact}`
    const source = await f.input(Buffer.from(zipSync({
      'docs/前端启动.md': strToU8(body),
      'big.png': new Uint8Array(3000000),
      'maven/settings.example.xml': strToU8(`<server>${fact}</server>`),
      'invalid.md': new Uint8Array([255, 0]),
    })), metadata)
    f.run(source)
    const { prepare, targets } = await linuxTools(f)
    const search = async (args: Record<string, unknown>) => {
      const operation = await prepare({ operation: 'search', sourceMessageId: source.message.id, referenceId: source.resourceId, query: fact, ...args }, REFERENCE_TOOLS.archive.name)
      const result = await operation.execute()
      const text = result.content.find(item => item.type === 'text')!.text
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(32768)
      return JSON.parse(text)
    }
    const page = await search({ limit: 1 })
    expect(page).toMatchObject({ items: [{ memberId: 'entry-0', name: 'docs/前端启动.md', offset: 2 }], nextOffset: 0, nextTextOffset: body.lastIndexOf(fact), complete: false })
    const rest = await search({ offset: page.nextOffset, textOffset: page.nextTextOffset })
    expect(rest).toMatchObject({
      items: [{ memberId: 'entry-0', offset: body.lastIndexOf(fact) }, { memberId: 'entry-2', offset: 8 }],
      nextOffset: null,
      complete: false,
      skipped: [{ reason: 'non_text' }, { reason: 'ZIP_NOT_UTF8_TEXT' }],
    })
    expect(await search({ memberId: 'entry-2', query: 'absent' })).toMatchObject({ items: [], complete: true })
    expect(await search({ query: 'absent' })).toMatchObject({ items: [], complete: false })
    await expect(search({ query: ' ' })).rejects.toThrow('VALIDATION_FAILED')
    await expect(search({ query: 'x'.repeat(129) })).rejects.toThrow('VALIDATION_FAILED')
    expect(targets).toEqual([])
  })

  it('caps cumulative expanded bytes and continues with the first unscanned member', async () => {
    const f = await fixture()
    const files = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`${i}.md`, Buffer.alloc(2 * 1024 * 1024, i === 4 ? 90 : 65)]))
    const source = await f.input(Buffer.from(zipSync(files)), metadata)
    f.run(source)
    const tool = createArchiveTool(f.access())
    const search = async (offset: number) => {
      const result = await tool.execute('test', { sourceMessageId: source.message.id, referenceId: source.resourceId, operation: 'search', query: 'ZZ', limit: 1, offset }, f.controller.signal, undefined, {} as ExtensionToolContext)
      return JSON.parse(result.content.find(item => item.type === 'text')!.text)
    }
    expect(await search(0)).toMatchObject({ scannedBytes: 8388608, items: [], complete: false, nextOffset: 4 })
    expect(await search(4)).toMatchObject({ items: [{ memberId: 'entry-4', offset: 0 }], nextOffset: 4, nextTextOffset: 2 })
  })

  it('reads a managed local archive but withholds the directory from an isolated child or a forged id', async () => {
    const f = await fixture()
    const source = await f.input(archive, metadata)
    const root = f.run(source)
    const tool = createArchiveTool(f.access())
    const input = { operation: 'list' as const, sourceMessageId: source.message.id, referenceId: source.resourceId }
    const list = (referenceId = source.resourceId) => tool.execute('test', { ...input, referenceId }, f.controller.signal, undefined, {} as ExtensionToolContext)
    expect(f.access().list({})).toMatchObject({ items: [identity(source)] })
    expect(JSON.stringify((await list()).content)).toContain('前端 启动.md')
    await expect(list(source.record.id)).rejects.toThrow('REFERENCE_NOT_AUTHORIZED')
    f.run(source, true, root)
    await expect(list()).rejects.toThrow('REFERENCE_NOT_AUTHORIZED')
    expect(f.access().list({})).toMatchObject({ items: [], total: 0 })
  })
})

describe('controlled Linux attachment copies', () => {
  it.each([['WSL', wsl], ['SSH', ssh]] as const)('requires approval and creates one byte-exact file_only copy on %s without leaking or using a host path', async (_, workspace) => {
    const f = await fixture()
    const source = await f.input(pdf, pdfOptions)
    f.run(source)
    const { state, files, prepare, targets } = await linuxTools(f, workspace)
    const input = createBuddyInputReference({ messageId: source.message.id, attachmentIds: [source.record.id], prompt: 'Copy', images: [] })
    const manifest = await f.attachments.materializeInputResources(input, 'task', undefined, readBuddyUserMessageContent(source.message.content))
    const { path, ...snapshotReference } = copyInput(source)
    expect(JSON.parse(manifest.split('\n')[1]!)[0]).toMatchObject({ content: 'file_only', snapshotReference })
    const listing = await (await prepare({}, REFERENCE_TOOLS.list.name)).execute()
    expect(JSON.parse(listing.content.find(item => item.type === 'text')!.text)).toMatchObject({ total: 1, items: [{ ...identity(source), textReadable: false }] })
    expect(f.access().list({})).toMatchObject({ total: 0 })
    await expect(prepare(identity(source), REFERENCE_TOOLS.read.name)).rejects.toThrow('REFERENCE_NOT_TEXT')
    expect(targets).toEqual([])
    expect(await (await prepare(copyInput(source))).authorize()).toBe('APPROVAL_DENIED')
    expect(files.size).toBe(0)
    state.approve = true
    const copy = await prepare(copyInput(source))
    expect(copy.classification).toMatchObject({ access: 'write', paths: [{ mode: 'create', path }], forceAsk: true })
    expect(await copy.authorize()).toBeNull()
    expect(files.size).toBe(0)
    const result = await copy.execute()
    expect(files.get('/work/copy.pdf')).toEqual(pdf)
    expect(JSON.stringify([targets, listing, result, copy.classification, manifest])).not.toContain(JSON.stringify(f.root).slice(1, -1))
    files.set('/work/copy.pdf', Buffer.from('user edited'))
    await expect(prepare(copyInput(source))).rejects.toThrow('EEXIST')
    expect(files.get('/work/copy.pdf')!.toString()).toBe('user edited')
    expect(await readFile(source.record.storedPath)).toEqual(pdf)
  })

  it.each([false, true])('refuses same-size replacement after approval without leaving a target file (managed=%s)', async (managed) => {
    const f = await fixture(managed)
    const source = await f.input(pdf, pdfOptions)
    f.run(source)
    const { state, prepare, files } = await linuxTools(f)
    state.approve = true
    const copy = await prepare(copyInput(source))
    expect(await copy.authorize()).toBeNull()
    const replacement = Buffer.from(pdf)
    replacement[replacement.length - 1] = 66
    await writeFile(source.record.storedPath, replacement)
    await expect(copy.execute()).rejects.toThrow('ATTACHMENT_INVALID')
    expect(files.size).toBe(0)
    if (managed) {
      await expect(prepare(copyInput(source))).rejects.toThrow('REFERENCE_NOT_AUTHORIZED')
    }
    else {
      const retry = await prepare(copyInput(source))
      expect(retry.classification.approval?.reuse?.operation).not.toEqual(copy.classification.approval?.reuse?.operation)
      const repeat = await prepare(copyInput(source))
      expect(repeat.classification.approval?.reuse?.operation).toEqual(retry.classification.approval?.reuse?.operation)
    }
  })

  it('continues reading saved text without creating a file when the target is read-only', async () => {
    const f = await fixture()
    const input = await f.input('First and second')
    f.run(input)
    const { prepare, state, targets } = await linuxTools(f)
    state.profile = 'read_only'
    const read = async (offset: number) => {
      const request = await prepare({ ...identity(input), offset, limit: 8 }, REFERENCE_TOOLS.read.name)
      expect(await request.authorize()).toBeNull()
      const result = await request.execute()
      return JSON.parse(result.content.find(item => item.type === 'text')!.text)
    }
    const first = await read(0)
    const second = await read(first.nextOffset)
    expect(first.text + second.text).toBe('First and second')
    await expect(prepare(copyInput(input))).rejects.toThrow('READ_ONLY_PROFILE')
    expect(targets).toEqual([])
  })

  it('checks the accepted branch, message owner and public cutoff rather than trusting resource identifiers', async () => {
    const f = await fixture()
    const ancestor = await f.input(pdf, pdfOptions)
    f.run(ancestor)
    const hidden = await f.input(pdf, pdfOptions)
    f.run(hidden)
    f.conversations.createBranch({ id: 'fork', conversationId: 'task', parentBranchId: 'task-branch', forkedFromMessageId: ancestor.message.id, createdAt: '2026-10-24T00:10:00.000Z', activate: true })
    const current = await f.input(pdf, { ...pdfOptions, branchId: 'fork' })
    f.run(current)
    const future = await f.input(pdf, { ...pdfOptions, branchId: 'fork' })
    f.run(future, false)
    const other = await f.input(pdf, { ...pdfOptions, conversationId: 'other' })
    f.run(other, false)
    const { prepare, files } = await linuxTools(f)
    for (const item of [hidden, future, other])
      await expect(prepare(copyInput(item))).rejects.toThrow('REFERENCE_NOT_AUTHORIZED')
    const copy = await prepare(copyInput(current))
    f.database.prepare(`UPDATE messages SET content_json = json_set(content_json, '$.resourceSnapshots[0].attachmentId', ?) WHERE id = ?`).run(hidden.record.id, current.message.id)
    expect(await copy.classification.validateBeforeExecution!()).toMatchObject({ blocked: true, reason: 'REFERENCE_NOT_AUTHORIZED' })
    const list = await (await prepare({}, REFERENCE_TOOLS.list.name)).execute()
    expect(JSON.parse(list.content.find(item => item.type === 'text')!.text)).toMatchObject({ total: 1, items: [identity(ancestor)] })
    expect(files.size).toBe(0)
  })

  it('limits isolated children to handed-off attachments and selected public messages, then rechecks the selection before writing', async () => {
    const f = await fixture()
    const hidden = await f.input(pdf, pdfOptions)
    f.run(hidden)
    const selected = await f.input(pdf, pdfOptions)
    f.run(selected)
    const handed = await f.input(pdf, pdfOptions)
    const root = f.run(handed)
    const child = f.run(handed, true, root)
    const { prepare, state, files } = await linuxTools(f)
    const listing = async () => {
      const result = await (await prepare({}, REFERENCE_TOOLS.list.name)).execute()
      return JSON.parse(result.content.find(item => item.type === 'text')!.text)
    }
    expect(await listing()).toMatchObject({ total: 0, items: [] })
    await expect(prepare(copyInput(handed))).rejects.toThrow('REFERENCE_NOT_AUTHORIZED')
    const work = createExecutionWorkRepository(f.database)
    const material = f.publications.listPublications('task', 'task-branch').find(item => item.kind === 'message' && item.messageId === selected.message.id)!
    work.configure(child, { contextMode: 'isolated', contextSourceIds: [material.sourceId] })
    f.database.prepare('UPDATE run_public_snapshots SET public_sequence = ? WHERE run_id = ?').run(f.publications.getPublicSnapshot(root), child)
    f.database.prepare(`INSERT INTO run_inputs (run_id, prompt, attachment_ids_json, context_items_json, created_at) VALUES (?, 'Copy', ?, '[]', ?)`).run(child, JSON.stringify([handed.record.id]), handed.message.createdAt)
    expect(await listing()).toMatchObject({ total: 2, nextOffset: null, items: [identity(handed), identity(selected)] })
    await expect(prepare(copyInput(hidden))).rejects.toThrow('REFERENCE_NOT_AUTHORIZED')
    state.approve = true
    const copy = await prepare(copyInput(selected))
    expect(await copy.authorize()).toBeNull()
    state.afterRead = () => work.configure(child, { contextMode: 'isolated', contextSourceIds: [] })
    await expect(copy.execute()).rejects.toThrow('REFERENCE_NOT_AUTHORIZED')
    expect(files.size).toBe(0)
    const explicit = await prepare(copyInput(handed))
    expect(await explicit.authorize()).toBeNull()
    await explicit.execute()
    expect(files.get('/work/copy.pdf')).toEqual(pdf)
  })

  it.each(['read-only', 'permit', 'directory', 'completed', 'cancel', 'closing'] as const)('blocks a %s change between authorization and write', async (change) => {
    const f = await fixture()
    const source = await f.input(pdf, pdfOptions)
    const runId = f.run(source)
    const { state, files, prepare } = await linuxTools(f)
    state.approve = true
    const copy = await prepare(copyInput(source))
    expect(await copy.authorize()).toBeNull()
    state.afterRead = () => {
      if (change === 'read-only')
        state.profile = 'read_only'
      if (change === 'permit')
        copy.revoke()
      if (change === 'directory')
        state.grantId = 'replacement'
      if (change === 'completed')
        f.database.prepare(`UPDATE runs SET status = 'completed' WHERE id = ?`).run(runId)
      if (change === 'cancel')
        f.controller.abort()
      if (change === 'closing')
        f.database.prepare(`UPDATE execution_state SET phase = 'closing' WHERE run_id = ?`).run(runId)
    }
    await expect(copy.execute()).rejects.toThrow()
    if (change === 'read-only')
      await expect(prepare(copyInput(source))).rejects.toThrow('READ_ONLY_PROFILE')
    expect(files.size).toBe(0)
  })

  it('rejects bypassed or changed calls and never falls back to a file on the host', async () => {
    const f = await fixture()
    const source = await f.input(pdf, pdfOptions)
    f.run(source)
    const { state, files, prepare } = await linuxTools(f)
    const copy = copyInput(source)
    await expect((await prepare(copy)).execute()).rejects.toThrow('TOOL_AUTHORIZATION_EXPIRED')
    await expect(prepare({ ...copy, sessionId: 'other' })).rejects.toThrow('VALIDATION_FAILED')
    await expect(prepare({ ...copy, path: '../outside' })).rejects.toThrow('INVALID_PATH')
    state.approve = true
    const approved = await prepare(copy)
    expect(await approved.authorize()).toBeNull()
    await expect(approved.execute({ ...copy, path: 'elsewhere' })).rejects.toThrow('TOOL_AUTHORIZATION_UNAVAILABLE')
    const missing = await prepare(copy)
    expect(await missing.authorize()).toBeNull()
    await rm(source.record.storedPath)
    await expect(missing.execute()).rejects.toThrow(/^ATTACHMENT_NOT_FOUND$/)
    expect(files.size).toBe(0)
  })
})

describe('saved attachment reference snapshots', () => {
  it('restores all 88 default pages of a saved MiB in one bounded read without hashing the attachment', async () => {
    const f = await fixture(true)
    const text = '0123456789abcdef'.repeat(65536)
    const source = await f.input(text)
    f.run(source)
    const access = f.access()
    const before = f.directBytes()
    let boundedBytes = 0
    const read = boundedFile.readBoundedFile
    vi.spyOn(boundedFile, 'readBoundedFile').mockImplementation(async (...args) => {
      const bytes = await read(...args)
      boundedBytes += bytes.length
      return bytes
    })
    const updates = vi.spyOn(Hash.prototype, 'update')
    const pages: string[] = []
    let offset: number | null = 0
    while (offset !== null) {
      const page = await access.readMaterial({ ...identity(source), offset })
      pages.push(page.text)
      offset = page.nextOffset
    }
    expect(pages.join('')).toBe(text)
    const hashSizes = updates.mock.calls.map(([chunk]) => Buffer.byteLength(chunk))
    expect({ pages: pages.length, read: boundedBytes + f.directBytes() - before, hashSizes }).toEqual({ pages: 88, read: 1048576, hashSizes: [] })
  })

  it('supports out-of-order UTF-16 pages and drops stale data on replacement, removal and cancellation', async () => {
    const f = await fixture(true)
    const source = await f.input('甲😀乙中')
    f.run(source)
    const access = f.access()
    const read = (offset: number, signal?: AbortSignal) => access.readMaterial({ ...identity(source), limit: 2, offset }, signal)
    expect(await read(3)).toMatchObject({ text: '乙中', complete: true })
    expect(await read(0)).toMatchObject({ text: '甲', nextOffset: 1 })
    await expect(read(2)).rejects.toThrow('TEXT_READ_OFFSET_INSIDE_SURROGATE_PAIR')
    expect(await read(1)).toMatchObject({ text: '😀', nextOffset: 3 })
    await expect(read(3, AbortSignal.abort())).rejects.toThrow()
    await writeFile(source.record.storedPath, '甲😀丙文')
    expect(await read(3)).toMatchObject({ text: '丙文' })
    await rm(source.record.storedPath)
    await expect(read(3)).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND' })
    await expect(read(0)).rejects.toThrow('REFERENCE_NOT_AUTHORIZED')
  })

  it.each(['cancel', 'replace'] as const)('does not publish an in-flight page after %s or reuse its stale bytes', async (change) => {
    const f = await fixture(true)
    const source = await f.input('original')
    f.run(source)
    const access = f.access()
    const controller = new AbortController()
    const read = boundedFile.readBoundedFile
    vi.spyOn(boundedFile, 'readBoundedFile').mockImplementationOnce(async (...args) => {
      const bytes = await read(...args)
      if (change === 'cancel')
        controller.abort()
      else
        await writeFile(source.record.storedPath, 'replaced')
      return bytes
    })
    await expect(access.readMaterial(identity(source), controller.signal)).rejects.toThrow()
    expect((await access.readMaterial(identity(source))).text).toBe(change === 'cancel' ? 'original' : 'replaced')
  })

  it('checks run and message visibility on every page including cache hits', async () => {
    const f = await fixture()
    const source = await f.input('private text')
    const root = f.run(source)
    const access = f.access()
    expect(await access.readMaterial({ ...identity(source), limit: 7 })).toMatchObject({ text: 'private', nextOffset: 7 })
    f.run(source, true, root)
    await expect(access.readMaterial({ ...identity(source), offset: 7 })).rejects.toThrow('REFERENCE_NOT_AUTHORIZED')
  })

  it('reads saved bytes by resource identity after the workspace copy changes without exposing host storage paths', async () => {
    const f = await fixture()
    const text = 'Original😀字\u0001'.repeat(5000)
    const input = await f.input(text)
    f.run(input)
    const access = f.access()
    const listing = access.list({})
    expect(listing).toMatchObject({ total: 1, nextOffset: null, items: [{ ...identity(input), title: 'input.txt' }] })
    const workspace = new AttachmentToolWorkspace(f.root)
    const workingPath = await workspace.materialize(input.record, Buffer.from(text))
    await writeFile(workingPath, 'Changed working copy')
    let offset: number | null = 0
    let restored = ''
    while (offset !== null) {
      const page = await access.readMaterial({ ...identity(input), offset })
      expect(page).toMatchObject({ state: 'snapshot', totalLength: text.length, offset })
      expect(new TextEncoder().encode(JSON.stringify(page.text)).byteLength).toBeLessThanOrEqual(32 * 1024)
      expect(JSON.stringify(page)).not.toContain(input.record.storedPath)
      restored += page.text
      offset = page.nextOffset
    }
    expect(restored).toBe(text)
    expect(await readFile(workingPath, 'utf8')).toBe('Changed working copy')
    expect(await readFile(input.record.storedPath, 'utf8')).toBe(text)
    expect(JSON.stringify(listing)).not.toContain(input.record.storedPath)
    expect(JSON.stringify(listing)).not.toContain(input.record.id)
    await expect(access.readMaterial({ ...identity(input), referenceId: input.record.id })).rejects.toThrow('REFERENCE_NOT_AUTHORIZED')
  })

  it('filters accepted branch history before counting and paging text attachments including SVG', async () => {
    const f = await fixture()
    const ancestor = await f.input('ancestor')
    f.run(ancestor)
    const hidden = await f.input('hidden branch')
    f.run(hidden)
    f.conversations.createBranch({ id: 'fork', conversationId: 'task', parentBranchId: 'task-branch', forkedFromMessageId: ancestor.message.id, createdAt: '2026-10-24T00:10:00.000Z', activate: true })
    const current = await f.input('<svg xmlns="http://www.w3.org/2000/svg"/>', { branchId: 'fork', name: 'diagram.svg', mimeType: 'image/svg+xml' })
    const runId = f.run(current)
    const future = await f.input('future', { branchId: 'fork' })
    f.run(future, false)
    const other = await f.input('other task', { conversationId: 'other' })
    f.run(other, false)
    const scope = f.references.activeScope('task', runId)!
    const first = f.references.attachmentSnapshots(scope, { limit: 1 })
    const second = f.references.attachmentSnapshots(scope, { offset: 1, limit: 1 })
    expect(first).toMatchObject({ total: 2, items: [{ sourceMessageId: current.message.id, referenceId: current.resourceId }] })
    expect(second).toMatchObject({ total: 2, items: [{ sourceMessageId: ancestor.message.id, referenceId: ancestor.resourceId }] })
    const access = f.access()
    expect(access.list({ limit: 1 })).toMatchObject({ total: 2, nextOffset: 1 })
    expect(access.list({ offset: 1, limit: 1 })).toMatchObject({ total: 2, nextOffset: null })
    expect((await access.readMaterial(identity(current))).text).toContain('<svg')
    for (const input of [hidden, future, other])
      await expect(access.readMaterial(identity(input))).rejects.toThrow('REFERENCE_NOT_AUTHORIZED')
  })

  it('keeps message identity distinct when resource ids are reused and rejects another task ownership', async () => {
    const f = await fixture()
    const first = await f.input('earlier snapshot', { resourceId: 'same-resource' })
    f.run(first)
    const second = await f.input('later snapshot', { resourceId: 'same-resource' })
    const runId = f.run(second)
    expect(first.record.id).not.toBe(second.record.id)
    expect((await f.access().readMaterial(identity(first))).text).toBe('earlier snapshot')
    expect((await f.access().readMaterial(identity(second))).text).toBe('later snapshot')
    const other = await f.input('another task secret', { conversationId: 'other' })
    f.run(other, false)
    f.database.prepare('UPDATE messages SET content_json = json_set(content_json, \'$.resourceSnapshots[0].attachmentId\', ?) WHERE id = ?').run(other.record.id, second.message.id)
    const page = f.references.attachmentSnapshots(f.references.activeScope('task', runId)!, {})
    expect(page).toMatchObject({ total: 1, items: [{ sourceMessageId: first.message.id }] })
    await expect(f.access().readMaterial(identity(second))).rejects.toThrow('REFERENCE_NOT_AUTHORIZED')
  })

  it('filters local isolated and mismatched same-task attachment identities before pagination', async () => {
    const f = await fixture()
    const hidden = await f.input('secret')
    f.run(hidden)
    const handed = await f.input('shared')
    const root = f.run(handed)
    f.database.prepare(`UPDATE messages SET content_json = json_set(content_json, '$.resourceSnapshots[0].attachmentId', ?) WHERE id = ?`).run(handed.record.id, hidden.message.id)
    expect(f.access().list({ limit: 1 })).toMatchObject({ total: 1, items: [identity(handed)], nextOffset: null })
    const child = f.run(handed, true, root)
    expect(f.access().list({})).toEqual({ total: 0, items: [], nextOffset: null })
    f.database.prepare(`INSERT INTO run_inputs (run_id, prompt, attachment_ids_json, context_items_json, created_at) VALUES (?, 'Read', ?, '[]', ?)`).run(child, JSON.stringify([handed.record.id]), handed.message.createdAt)
    expect(f.access().resolveInputAttachment(handed.record.id, handed.message.id)).toEqual({ sourceMessageId: handed.message.id, referenceId: handed.resourceId })
    expect(f.access().resolveInputAttachment(hidden.record.id, hidden.message.id)).toBeUndefined()
    expect(await f.access().readMaterial(identity(handed))).toMatchObject({ text: 'shared' })
    const request = createBuddyInputReference({ messageId: 'synthetic-trigger', prompt: 'Inspect the handoff', images: [], attachmentIds: [handed.record.id] })
    const manifest = await f.attachments.materializeInputResources(request, 'task', undefined, null, {
      canUse: name => name === REFERENCE_TOOLS.read.name,
      resolveSource: (id, messageId) => f.access().resolveInputAttachment(id, messageId),
    })
    expect(JSON.parse(manifest.split('\n')[1]!)[0]).toMatchObject({ content: 'file_only', readTool: REFERENCE_TOOLS.read.name, snapshotRead: identity(handed) })
    f.database.prepare('UPDATE messages SET content_json = json_remove(content_json, \'$.resourceSnapshots\') WHERE id = ?').run(handed.message.id)
    expect(f.access().resolveInputAttachment(handed.record.id, handed.message.id)).toBeUndefined()
    await expect(f.access().readMaterial({ ...identity(handed), offset: 3 })).rejects.toThrow('REFERENCE_NOT_AUTHORIZED')
    await expect(f.access().readMaterial(identity(hidden))).rejects.toThrow('REFERENCE_NOT_AUTHORIZED')
  })

  it('reads only validated projection metadata with message ownership and deferred bindings', async () => {
    const f = await fixture()
    const input = await f.input('snapshot')
    f.database.prepare('UPDATE messages SET content_json = json_set(content_json, \'$.materialProjection\', json(?)) WHERE id = ?').run(JSON.stringify({ deferredReferences: false, deferredResourceIds: [input.resourceId] }), input.message.id)
    const projection = f.references.inputProjection('task', input.message.id)
    expect(projection).toEqual({ materialProjection: { deferredReferences: false, deferredResourceIds: [input.resourceId] }, resourceSnapshots: [{ resourceId: input.resourceId, attachmentId: input.record.id }] })
    expect(projection).not.toHaveProperty('userContent')
    expect(f.references.inputProjection('other', input.message.id)).toBeNull()
    f.database.prepare('UPDATE messages SET content_json = json_set(content_json, \'$.materialProjection.deferredResourceIds\', json(?)) WHERE id = ?').run(JSON.stringify(['unbound-resource']), input.message.id)
    expect(f.references.inputProjection('task', input.message.id)).toBeNull()
    f.database.prepare('UPDATE messages SET content_json = json_set(content_json, \'$.materialProjection\', ?) WHERE id = ?').run('invalid projection', input.message.id)
    expect(f.references.inputProjection('task', input.message.id)).toBeNull()
  })

  it.each(['abort', 'run completed', 'message deleted'])('revalidates %s after asynchronous snapshot reading', async (change) => {
    const f = await fixture()
    const input = await f.input('Private saved bytes')
    const runId = f.run(input)
    let signalRead!: () => void
    let releaseRead!: () => void
    const started = new Promise<void>((resolve) => {
      signalRead = resolve
    })
    const gate = new Promise<void>((resolve) => {
      releaseRead = resolve
    })
    const access = f.access({
      getInputMetadata: (...args) => f.attachments.getInputMetadata(...args),
      readText: async (...args) => {
        const text = await f.attachments.readText(...args)
        signalRead()
        await gate
        return text
      },
    })
    const pending = access.readMaterial(identity(input))
    await started
    if (change === 'abort')
      f.controller.abort()
    if (change === 'run completed')
      f.database.prepare('UPDATE runs SET status = \'completed\' WHERE id = ?').run(runId)
    if (change === 'message deleted')
      f.database.prepare('DELETE FROM messages WHERE id = ?').run(input.message.id)
    releaseRead()
    await expect(pending).rejects.toThrow()
  })
})
