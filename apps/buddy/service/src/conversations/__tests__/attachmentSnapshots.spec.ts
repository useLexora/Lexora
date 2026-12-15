import type { ExtensionAPI, ExtensionToolContext, ToolCallEvent, ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { BuddyExecutionProfile } from '../../../../shared/permissions/executionProfile'
import type { LinuxWorkspace } from '../../../../shared/spaces/linuxWorkspace'
import { Buffer } from 'node:buffer'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createBuddyUserContent, readBuddyUserMessageContent } from '../../../../shared/conversation/buddyUserContent'
import { createBuddyInputReference } from '../../agent/context/BuddyInputReference'
import { AttachmentService } from '../../attachments/AttachmentService'
import { AttachmentToolWorkspace } from '../../attachments/AttachmentToolWorkspace'
import { PermissionEngine } from '../../permissions/PermissionEngine'
import { ToolAuthorizationService } from '../../permissions/ToolAuthorizationService'
import { createAttachmentRepository } from '../../storage/attachmentRepository'
import { BuddyDataPaths } from '../../storage/BuddyDataPaths'
import { createConversationHistoryStore } from '../../storage/conversationHistoryRepository'
import { createConversationRepository } from '../../storage/conversationRepository'
import { createConversationTreeRepository } from '../../storage/conversationTreeRepository'
import { openBuddyDatabase } from '../../storage/database'
import { createExecutionRepository } from '../../storage/executionRepository'
import { createExecutionWorkRepository } from '../../storage/executionWorkRepository'
import { createExtensionReferenceRepository } from '../../storage/extensionReferenceRepository'
import { createRunRepository } from '../../storage/runRepository'
import { ReferenceSnapshotAccess } from '../ReferenceSnapshotAccess'
import { createReferenceSnapshotCapability } from '../referenceSnapshotExtension'
import { REFERENCE_TOOLS } from '../referenceSnapshotToolContract'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0))
    await cleanup()
})

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'saved-text-attachments-'))
  const database = openBuddyDatabase({ databasePath: ':memory:' })
  const conversations = createConversationRepository(database)
  const repository = createAttachmentRepository(database)
  const attachments = new AttachmentService({ paths: new BuddyDataPaths(root), repository })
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
  function run(input: { message: { id: string, conversationId: string, branchId: string, createdAt: string } }, activate = true, parentRunId?: string) {
    const id = `run-${++sequence}`
    createRunRepository(database).create({ id, conversationId: input.message.conversationId, branchId: input.message.branchId, triggeringMessageId: input.message.id, provider: 'fixture', model: 'fixture', purpose: 'chat', status: 'running', piSessionFile: null, approvalPolicy: 'policy', executionProfile: 'read_only', startedAt: input.message.createdAt, ...parentRunId ? { parentRunId, rootRunId: parentRunId, executionKind: 'npc_child' } : {} })
    if (activate)
      currentRunId = id
    return id
  }
  function access(service: Pick<AttachmentService, 'getInputMetadata' | 'readText'> = attachments) {
    return new ReferenceSnapshotAccess({ conversationId: 'task', getRunId: () => currentRunId, references, attachments: service, signal: controller.signal })
  }
  return { root, database, conversations, attachments, references, executions, publications, controller, input, run, access, getRunId: () => currentRunId }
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
    publications: f.publications,
    attachments: {
      getInputMetadata: (...args) => f.attachments.getInputMetadata(...args),
      readText: (...args) => f.attachments.readText(...args),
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
  return { files, targets, state, prepare }
}

function copyInput(input: Parameters<typeof identity>[0]) {
  return { sourceMessageId: input.message.id, referenceId: input.resourceId, path: 'copy.pdf' }
}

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
    await rm(source.record.storedPath)
    const missing = await prepare(copy)
    expect(await missing.authorize()).toBeNull()
    await expect(missing.execute()).rejects.toThrow(/^ATTACHMENT_NOT_FOUND$/)
    expect(files.size).toBe(0)
  })
})

describe('saved attachment reference snapshots', () => {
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
