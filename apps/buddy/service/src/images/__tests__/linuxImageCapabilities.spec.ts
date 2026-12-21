import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { LinuxWorkspace } from '../../../../shared/spaces/linuxWorkspace'
import type { BuddyCapabilityContext } from '../../agent/extensions/BuddyCapability'
import type { LinuxFileTarget, SpaceFileService } from '../../spaces/SpaceFileService'
import type { ImageGenerationInput } from '../ImageGenerationGateway'
import type { ImageReadingInput } from '../ImageReadingService'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { describe, expect, it, onTestFinished } from 'vitest'
import { createBuddyUserContent } from '../../../../shared/conversation/buddyUserContent'
import { imageReadingLimits } from '../../../../shared/images/ocrService'
import { ArtifactService } from '../../artifacts/ArtifactService'
import { AttachmentService } from '../../attachments/AttachmentService'
import { ImageBlobStore } from '../../attachments/ImageBlobStore'
import { RunEventQueries } from '../../events/RunEventQueries'
import { PermissionEngine } from '../../permissions/PermissionEngine'
import { LinuxSessionWorkspace } from '../../spaces/LinuxSessionWorkspace'
import { createExecutionStorageFixture, executionNow } from '../../storage/__tests__/executionFixture'
import { createArtifactRepository } from '../../storage/artifactRepository'
import { createAttachmentRepository } from '../../storage/attachmentRepository'
import { BuddyDataPaths } from '../../storage/BuddyDataPaths'
import { createConversationTreeRepository } from '../../storage/conversationTreeRepository'
import { createRunInputRepository } from '../../storage/runInputRepository'
import { readImageGenerationToolDetails } from '../imageGenerationToolContract'
import { ImageRequestStore } from '../ImageRequestStore'
import { ImageTransformService } from '../ImageTransformService'
import { readImageTransformToolDetails } from '../imageTransformToolContract'
import { createLinuxImageCapabilities } from '../linuxImageCapabilities'
import { pngBytes, primaryModel } from './pluginImageFixtures'

const remotePng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAFElEQVR4AQEJAPb/AAD/AP//AAD/EPgD/UE7EkoAAAAASUVORK5CYII=', 'base64')
const localPng = pngBytes()
const account = { home: '/home/dev', uid: 1000, user: 'dev' }
const ssh = { ...account, alias: 'fixture', identity: 'a'.repeat(64) }
const wsl = { ...account, distributionId: randomUUID(), distributionName: 'Fixture' }
const read = 'lexora_image_read'
const generate = 'lexora_image_generate'
const transform = 'lexora_image_chroma_key'

async function fixture(environment: LinuxWorkspace = ssh) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'linux-images-')))
  const cwd = posix.isAbsolute(root) ? root : '/home/dev/work'
  const paths = new BuddyDataPaths(join(root, 'core'))
  const db = createExecutionStorageFixture()
  onTestFinished(async () => {
    db.database.close()
    await rm(root, { recursive: true, force: true })
  })
  await mkdir(paths.root)
  await writeFile(join(root, 'same.png'), localPng)
  await writeFile(join(root, 'host-only.png'), localPng)
  await writeFile(join(root, 'result.png'), localPng)
  const state = { allowed: true, revokeAfterGeneration: false, swapAfterWrite: false, multiple: false, derivedText: '' }
  const files = new Map<string, Buffer>([['same.png', remotePng]])
  const reads: Array<{ path: string, limit: number }> = []
  const workspace = new LinuxSessionWorkspace({
    ...'alias' in environment ? { ssh: environment } : { wsl: environment },
    id: 'space',
    name: 'Images',
    memoryScope: 'space_only',
    primaryDirectory: { id: randomUUID(), revision: 1, root: cwd, canonicalRoot: cwd, spaceId: 'space', revokedAt: null, createdAt: '', updatedAt: '', accessGrantedAt: '', resourcesTrustedAt: '' },
    additionalDirectories: [],
    icon: 'folder',
    iconColor: 'default',
    activeRunCount: 0,
    createdAt: '',
    updatedAt: '',
    revokedAt: null,
  }, {
    async readLinuxBytes(target: LinuxFileTarget, limit: number, signal: AbortSignal) {
      signal?.throwIfAborted()
      expect(target.expected.workspace).toMatchObject(environment)
      reads.push({ path: target.path, limit })
      const bytes = files.get(target.path)
      if (!bytes || bytes.length > limit)
        throw new Error('FILE_UNAVAILABLE')
      return bytes
    },
    async writeLinuxBytes(target: LinuxFileTarget, bytes: Uint8Array, signal: AbortSignal) {
      signal.throwIfAborted()
      expect(target.expected.workspace).toMatchObject(environment)
      if (files.has(target.path))
        throw new Error('FILE_CONFLICT')
      files.set(target.path, state.swapAfterWrite ? localPng : Buffer.from(bytes))
    },
    async locate(target: LinuxFileTarget) {
      if (!files.has(target.path))
        throw new Error('FILE_NOT_FOUND')
      return { path: posix.join(cwd, target.path), kind: 'file' }
    },
  } as unknown as SpaceFileService)
  const conversationId = 'conversation'
  const runId = randomUUID()
  const messageId = 'image-input'
  db.conversations.createMessage({ id: messageId, conversationId, branchId: 'branch', role: 'user', runId: null, createdAt: executionNow, content: { resourceSnapshots: [], userContent: createBuddyUserContent('Compare images') } })
  db.runs.create({ id: runId, conversationId, branchId: 'branch', triggeringMessageId: messageId, buddyId: 'default', actorSnapshot: db.snapshot('default'), provider: 'fixture', model: 'fixture', purpose: 'chat', status: 'running', piSessionFile: null, startedAt: executionNow, approvalPolicy: 'policy', executionProfile: 'workspace_write' })
  const records = createAttachmentRepository(db.database)
  const storedPath = join(paths.root, 'original.png')
  await writeFile(storedPath, localPng)
  records.create({ id: 'attached', name: 'original.png', conversationId, messageId, draftId: null, mimeType: 'image/png', storedPath, sizeBytes: localPng.length, createdAt: executionNow })
  db.database.prepare('INSERT INTO run_inputs (run_id, prompt, attachment_ids_json, context_items_json, created_at) VALUES (?, ?, ?, ?, ?)').run(runId, 'Compare', '["attached"]', '[]', executionNow)
  const artifacts = new ArtifactService({ repository: createArtifactRepository(db.database), paths })
  const [snapshot, hidden] = await artifacts.presentLinuxOutputs({ conversationId, paths: ['same.png', 'same.png'], workspace })
  db.conversations.create({ id: 'other', branchId: 'other-branch', createdAt: executionNow, title: 'Unrelated', spaceId: null, approvalPolicy: 'policy', executionProfile: 'workspace_write' })
  const [foreign] = await artifacts.presentLinuxOutputs({ conversationId: 'other', paths: ['same.png'], workspace })
  const [host] = await artifacts.presentOutputs({ conversationId, cwd: root, paths: ['host-only.png'], grants: [{ root, canonicalRoot: root, kind: 'workspace', grantId: 'local' }] })
  db.database.prepare('INSERT INTO run_events (run_id, sequence, event_type, payload_json, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(runId, 1, 'output.produced', JSON.stringify({ artifactIds: [snapshot!.id, host!.id, foreign!.id], sourceToolCallId: 'present', sourceToolName: 'lexora_output_present' }), executionNow)
  reads.length = 0
  const inputs: ImageGenerationInput[] = []
  const inspections: ImageReadingInput[] = []
  const imageTransformService = new ImageTransformService({ artifacts })
  const services = {
    conversations: db.conversations,
    publications: createConversationTreeRepository(db.database),
    executions: db.executions,
    runInputs: createRunInputRepository(db.database),
    runEvents: new RunEventQueries(db.database),
    attachmentService: new AttachmentService({ paths, repository: records }),
    artifactService: artifacts,
    imageRequests: new ImageRequestStore(paths),
    imageTransformService,
    imageGenerationGateway: {
      supports: () => true,
      async generate(input: ImageGenerationInput) {
        await input.onSubmitting?.()
        inputs.push(input)
        if (state.revokeAfterGeneration)
          state.allowed = false
        const image = { bytes: remotePng, mimeType: 'image/png' as const }
        return { images: state.multiple ? [image, image] : [image], responseId: 'generated' }
      },
    },
  }
  const signal = new AbortController().signal
  const permits = new Map<string, string>()
  const context: BuddyCapabilityContext = {
    conversationId,
    cwd,
    executionProfile: 'workspace_write',
    sessionMode: 'interactive',
    grants: [],
    signal,
    getRunId: () => runId,
    linuxWorkspace: environment,
    imageReading: {
      store: new ImageBlobStore(join(paths.root, 'images')),
      readImage: async (input) => {
        inspections.push(input)
        if (state.derivedText)
          return { kind: 'text', text: state.derivedText, operation: input.operation, source: { target: { kind: 'ocr', api: 'paddleocr' }, requestId: 'fixture', attempt: 1, title: 'OCR', owner: 'fixture' } }
        return { kind: 'native', images: input.images }
      },
    },
    assertExecutionPermit(id, name, input) {
      if (!state.allowed || permits.get(id) !== JSON.stringify({ name, input }))
        throw new Error('TOOL_AUTHORIZATION_UNAVAILABLE')
    },
    linuxSessionWorkspace: workspace,
  }
  const capabilities = createLinuxImageCapabilities(context, services)
  const tools = new Map<string, ToolDefinition>()
  for (const capability of capabilities) {
    await capability.extension.factory({
      registerTool(tool: ToolDefinition) {
        tools.set(tool.name, tool)
      },
      on() {},
    } as unknown as ExtensionAPI)
  }
  onTestFinished(async () => {
    await Promise.all(capabilities.map(capability => capability.dispose?.()))
    await imageTransformService.dispose()
  })
  const sessionManager = SessionManager.inMemory(root)
  const toolContext = { cwd: root, model: primaryModel, sessionManager, signal } as unknown as ExtensionToolContext
  const execute = (name: string, input: Record<string, unknown>, id: string = randomUUID()) => {
    permits.set(id, JSON.stringify({ name, input }))
    return tools.get(name)!.execute(id, input, signal, undefined, toolContext)
  }
  const classify = async (toolName: string, input: Record<string, unknown>) => {
    for (const capability of capabilities) {
      const facts = await capability.classify({ type: 'tool_call', toolName, toolCallId: 'call', input }, signal)
      if (facts)
        return facts
    }
  }
  return { root, cwd, context, services, snapshot: snapshot!, hidden: hidden!, host: host!, foreign: foreign!, files, reads, inputs, inspections, artifacts, state, execute, classify, sessionManager }
}

describe('linux image capabilities', () => {
  it.each([['SSH', ssh], ['WSL', wsl]] as const)('reads %s bytes instead of a same-name host file and orders distinct Core snapshots in one request', async (_, environment) => {
    const f = await fixture(environment)
    const blob = await f.context.imageReading!.store.put(localPng.toString('base64'))
    const media = { version: 1, images: [{ ...blob, contentIndex: 0, mimeType: 'image/png' }] }
    f.sessionManager.appendMessage({ role: 'toolResult', toolCallId: 'source', toolName: 'fixture', timestamp: 1, isError: false, content: [{ type: 'image', data: '', mimeType: 'image/png' }], buddyToolMedia: media } as never)
    const absolute = posix.join(f.cwd, 'same.png')
    const images = ['same.png', 'attachment:attached', `artifact:${f.snapshot.id}`, `image:${blob.sha256}`, absolute]
    const input = { images, question: 'Compare' }
    expect(await f.classify(read, input)).toEqual({ access: 'read', paths: [{ mode: 'existing', path: 'same.png' }, { mode: 'existing', path: absolute }] })
    await f.execute(read, input)
    expect(f.inspections[0]!.images.map(item => item.image.data)).toEqual([remotePng, localPng, remotePng, localPng, remotePng].map(bytes => bytes.toString('base64')))
    expect(f.reads).toEqual([{ path: 'same.png', limit: imageReadingLimits.inputBytes }, { path: 'same.png', limit: imageReadingLimits.inputBytes - 2 * (remotePng.length + localPng.length) }])
    await expect(f.execute(read, { images: ['host-only.png'], question: 'Inspect' })).rejects.toThrow('FILE_UNAVAILABLE')
    await expect(f.execute(read, { images: ['../escape.png'], question: 'Inspect' })).rejects.toThrow()
    expect(f.inspections).toHaveLength(1)
    const listed = JSON.stringify(await f.execute('lexora_image_list', {}))
    expect(listed).toContain('attachment:attached')
    expect(listed).toContain(`artifact:${f.snapshot.id}`)
    expect(listed).not.toContain(f.host.id)
    expect(listed).not.toContain(f.hidden.id)
    expect(listed).not.toContain(f.foreign.id)
    expect(listed).not.toContain(`linux-${f.snapshot.directoryGrantId}`)
    expect(listed).not.toContain('linux-images-')
  })

  it('keeps long derived text bounded without exposing a host scratch path', async () => {
    const f = await fixture()
    f.state.derivedText = 'a'.repeat(120 * 1024)
    const result = await f.execute(read, { images: ['same.png'], operation: 'extract', question: 'Read' })
    expect(result.details).toMatchObject({ textMaterial: { complete: false, next: null, continuation: 'unavailable' } })
    expect(JSON.stringify(result)).not.toContain('linux-images-')
  })

  it('rejects unselected and non-snapshot artifacts consistently across inspection, generation and transform', async () => {
    const f = await fixture()
    for (const id of [f.host.id, f.hidden.id, f.foreign.id]) {
      await expect(f.execute(read, { images: [`artifact:${id}`], question: 'Inspect' })).rejects.toThrow('IMAGE_REFERENCE_NOT_VISIBLE')
      const denied = await f.execute(generate, { prompt: 'Edit', outputPath: 'no.png', referenceIds: [id] })
      expect(denied.details).toMatchObject({ code: 'IMAGE_GENERATION_REFERENCE_UNAVAILABLE', outcome: 'failed' })
      const transformed = await f.execute(transform, { sourceArtifactId: id, outputPath: 'no.png' })
      expect(transformed.details).toMatchObject({ artifactIds: [], code: expect.any(String) })
    }
    await expect(f.execute(read, { images: ['artifact:attached'], question: 'Inspect' })).rejects.toThrow('IMAGE_REFERENCE_UNAVAILABLE')
    expect(f.inspections).toEqual([])
    expect(f.inputs).toEqual([])
    expect([...f.files.keys()]).toEqual(['same.png'])
  })

  it.each([['SSH', ssh], ['WSL', wsl]] as const)('edits ordered %s paths and snapshots without reading or writing a same-name host file', async (_, environment) => {
    const f = await fixture(environment)
    const input = { outputPath: 'result', prompt: 'Edit', images: ['same.png', 'attachment:attached', `artifact:${f.snapshot.id}`] }
    expect(await f.classify(generate, input)).toEqual({ access: 'write', paths: [{ mode: 'create', path: 'result.png' }], readPaths: ['same.png'] })
    await f.execute(generate, input)
    expect(f.inputs[0]!.inputImages.map(image => image.data)).toEqual([remotePng, localPng, remotePng].map(bytes => bytes.toString('base64')))
    expect(f.files.get('result.png')).toEqual(remotePng)
    expect(await readFile(join(f.root, 'result.png'))).toEqual(localPng)
    const denied = await f.execute(generate, { ...input, outputPath: 'denied', images: ['host-only.png'] })
    expect(denied.details).toMatchObject({ code: 'IMAGE_GENERATION_REFERENCE_UNAVAILABLE' })
    expect(f.inputs).toHaveLength(1)
  })

  it('uses ordered visible references, writes the approved Linux destination once and returns a verified Core snapshot without a host path', async () => {
    const f = await fixture()
    const input = { outputPath: 'result', prompt: 'Edit', referenceIds: ['attached', f.snapshot.id] }
    expect(await f.classify(generate, input)).toEqual({ access: 'write', paths: [{ mode: 'create', path: 'result.png' }] })
    const generated = await f.execute(generate, input, 'single-call')
    const details = readImageGenerationToolDetails(generated)!
    expect(generated.details).toMatchObject({ outputs: [{ artifactId: expect.any(String), path: posix.join(f.cwd, 'result.png'), mimeType: 'image/png' }] })
    expect(f.inputs[0]!.inputImages.map(value => value.data)).toEqual([localPng.toString('base64'), remotePng.toString('base64')])
    expect(f.files.get('result.png')).toEqual(remotePng)
    expect(await readFile(join(f.root, 'result.png'))).toEqual(localPng)
    const location = f.artifacts.resolveConversationArtifactLocation(f.context.conversationId, details.artifactIds[0]!)
    expect(location.linuxSnapshot).toBe(true)
    expect(await readFile(location.canonicalPath)).toEqual(remotePng)
    expect(JSON.stringify(generated)).not.toContain(`linux-${location.resource.directoryGrantId}`)
    expect(await f.execute(generate, input, 'single-call')).toEqual(generated)
    expect(f.inputs).toHaveLength(1)
  })

  it('runs the native chroma transform in Core and snapshots only the new Linux file', async () => {
    const f = await fixture()
    const input = { outputPath: 'result', sourceArtifactId: f.snapshot.id }
    expect(await f.classify(transform, input)).toEqual({ access: 'write', paths: [{ mode: 'create', path: 'result.png' }] })
    const result = await f.execute(transform, input)
    const id = readImageTransformToolDetails(result)!.artifactIds[0]!
    expect(result.content).toMatchObject([{ type: 'text', text: expect.stringContaining(`"inlineRef":"artifact-image:${id}"`) }])
    const location = f.artifacts.resolveConversationArtifactLocation(f.context.conversationId, id)
    expect(location.linuxSnapshot).toBe(true)
    expect(await readFile(location.canonicalPath)).toEqual(f.files.get('result.png'))
    expect(f.files.get('result.png')).not.toEqual(remotePng)
    expect(await readFile(join(f.root, 'result.png'))).toEqual(localPng)
  })

  it('exposes the actual PNG path for manual approval and keeps both writes subject to read-only limits', async () => {
    const f = await fixture()
    const permissions = new PermissionEngine({ platform: 'linux', classifyPath: ({ path, mode }) => f.context.linuxSessionWorkspace!.classify(path, mode) })
    for (const toolName of [generate, transform]) {
      const input = { outputPath: 'folder/image', ...toolName === generate ? { prompt: 'Create' } : { sourceArtifactId: f.snapshot.id } }
      const facts = await f.classify(toolName, input)
      if (!facts || 'blocked' in facts)
        throw new Error('Expected a classified image write')
      const request = { ...facts, toolName, arguments: input, approvalAvailable: true, owner: { id: 'space', kind: 'space' as const }, cwd: f.cwd, grants: [], profile: 'workspace_write' as const, approvalPolicy: 'manual' as const }
      expect(await permissions.decide(request)).toMatchObject({ type: 'ask', paths: [{ path: posix.join(f.cwd, 'folder/image.png'), zone: 'workspace' }] })
      expect(await permissions.decide({ ...request, profile: 'read_only' })).toMatchObject({ type: 'deny', code: 'READ_ONLY_PROFILE' })
      expect(await permissions.decide({ ...request, profile: 'full_access', fileAccessLimit: 'read_only' })).toMatchObject({ type: 'deny', code: 'READ_ONLY_PROFILE' })
    }
  })

  it('declines unavailable tools, refuses overwrite before submission and rechecks permissions after generation', async () => {
    const f = await fixture()
    const restricted = createLinuxImageCapabilities({ ...f.context, assertExecutionPermit: undefined, imageReading: undefined }, f.services)
    expect(restricted.flatMap(capability => capability.disclosure?.flatMap(entry => entry.tools.map(tool => tool.name)))).toEqual(['lexora_image_list'])
    for (const outputPath of ['same.png', '../outside', '/outside/result.png', 'bad.jpg']) {
      const result = await f.execute(generate, { outputPath, prompt: 'Create' })
      expect(result.details).toMatchObject({ code: 'IMAGE_GENERATION_OUTPUT_UNAVAILABLE', outcome: 'failed' })
    }
    f.state.allowed = false
    await expect(f.execute(read, { images: ['same.png'], question: 'Inspect' })).rejects.toThrow('TOOL_AUTHORIZATION_UNAVAILABLE')
    expect(f.reads).toEqual([])
    const denied = await f.execute(generate, { outputPath: 'denied.png', prompt: 'Create' })
    expect(denied.details).toMatchObject({ outcome: 'failed', diagnostic: { fileErrorCode: 'TOOL_AUTHORIZATION_UNAVAILABLE' } })
    expect(f.inputs).toEqual([])
    f.state.allowed = true
    f.state.revokeAfterGeneration = true
    const result = await f.execute(generate, { outputPath: 'new.png', prompt: 'Create' })
    expect(result.details).toMatchObject({ outcome: 'partial', artifactIds: [] })
    expect(f.inputs).toHaveLength(1)
    expect([...f.files.keys()]).toEqual(['same.png'])
  })

  it('does not publish substituted bytes and blocks a repeated submission after an incomplete publication', async () => {
    const f = await fixture()
    f.state.swapAfterWrite = true
    const input = { outputPath: 'changed.png', prompt: 'Create' }
    const result = await f.execute(generate, input)
    expect(result.details).toMatchObject({ outcome: 'partial', artifactIds: [], retainedOutputs: [{ path: posix.join(f.cwd, 'changed.png') }] })
    expect((await f.execute(generate, input)).details).toMatchObject({ code: 'IMAGE_GENERATION_BLOCKED', outcome: 'partial' })
    expect(f.inputs).toHaveLength(1)
  })

  it('never writes unapproved sibling files for multiple returned PNGs', async () => {
    const f = await fixture()
    f.state.multiple = true
    const result = await f.execute(generate, { outputPath: 'batch.png', prompt: 'Create' })
    expect(result.details).toMatchObject({ outcome: 'partial', artifactIds: [] })
    expect([...f.files.keys()]).toEqual(['same.png'])
  })
})
