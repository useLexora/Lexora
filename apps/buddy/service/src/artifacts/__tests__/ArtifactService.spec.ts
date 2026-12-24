import type { Model } from '@earendil-works/pi-ai'
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { DatabaseSync } from 'node:sqlite'
import type { CapturedFileWriter } from '../../changes/CapturedFileWriter'
import type { DirectoryGrant } from '../../directories/resolveGrantedPath'
import type { ArtifactEvent } from '../ArtifactService'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'
import { MutationCoordinator } from '../../changes/MutationCoordinator'
import { RunEventProjector } from '../../events/RunEventProjector'
import { FileResourceCoordinator } from '../../files/FileResourceCoordinator'
import { NativeFileEngine } from '../../files/NativeFileEngine'
import { ImageGenerationMaterialStore } from '../../images/ImageGenerationMaterialStore'
import { ImageGenerationService } from '../../images/ImageGenerationService'
import { createArtifactRepository } from '../../storage/artifactRepository'
import { BuddyDataPaths } from '../../storage/BuddyDataPaths'
import { createConversationDirectoryGrantRepository } from '../../storage/conversationDirectoryGrantRepository'
import { createConversationRepository } from '../../storage/conversationRepository'
import { openBuddyDatabase } from '../../storage/database'
import { createRunRepository } from '../../storage/runRepository'
import { ArtifactService, BUDDY_ARTIFACT_TEXT_BYTES_LIMIT, BUDDY_ARTIFACT_TOTAL_BYTES_LIMIT } from '../ArtifactService'
import { classifyOutputPresentTool, isOutputPresentToolInput, outputPresentParameters } from '../artifactToolContract'
import { createOutputPresentationExtension } from '../outputPresentationExtension'

const databases: DatabaseSync[] = []
const directories: string[] = []
const publications: ReturnType<typeof createArtifactPublicationFixture>[] = []

afterEach(async () => {
  for (const publication of publications.splice(0))
    await publication.dispose()
  for (const database of databases.splice(0))
    database.close()
  await Promise.all(directories.splice(0).map(path => rm(path, { force: true, recursive: true })))
})

describe('transferred Linux output snapshots', () => {
  it('transfers only requested bytes, keeps duplicate names distinct and never resolves remote paths on the host', async () => {
    const f = await createFixture()
    const decoy = join(f.workspace, 'report.txt')
    await writeFile(decoy, 'host only')
    const tools: ToolDefinition[] = []
    const options = {
      artifactService: f.service,
      conversationId: 'conversation-1',
      cwd: f.workspace,
      grants: f.grants,
      getRunId: () => 'run-1',
      linuxWorkspace: { alias: 'dev', identity: 'a'.repeat(64), home: '/home/dev', uid: 1000, user: 'dev' },
    }
    const register = async (bytes?: (path: string, maxBytes: number) => Promise<Buffer>) => {
      const extension = createOutputPresentationExtension({ ...options, linuxSessionWorkspace: bytes ? { bytes } : undefined })
      await extension.factory({ registerTool: (tool: ToolDefinition) => tools.push(tool), on() {} } as unknown as ExtensionAPI)
      return (paths: string[]) => tools.at(-1)!.execute('call', { paths }, undefined, undefined, {} as ExtensionToolContext)
    }
    const disabled = await register()
    await expect(disabled([decoy])).resolves.toMatchObject({ details: { artifactIds: [], code: 'BUDDY_CAPABILITY_UNAVAILABLE' } })
    const failed = await register(async () => {
      throw Object.assign(new Error('private diagnostic'), { code: 'FILE_CHANGED' })
    })
    const denied = await failed([decoy])
    expect(denied.details).toEqual({ artifactIds: [], code: 'FILE_CHANGED' })
    expect(JSON.stringify(denied)).not.toContain('private diagnostic')
    expect(f.repository.listForConversation(options.conversationId)).toEqual([])
    const first = Buffer.from('Linux data')
    const second = Buffer.from([0, 1, 255])
    const transfer = await register(async (path, maxBytes) => {
      if (path === decoy)
        return first
      expect(maxBytes).toBe(BUDDY_ARTIFACT_TOTAL_BYTES_LIMIT - first.length)
      return second
    })
    const result = await transfer([decoy, 'other/report.txt'])
    const { artifactIds } = result.details as { artifactIds: string[] }
    expect(new Set(artifactIds).size).toBe(2)
    expect(JSON.stringify(result)).not.toContain(f.root)
    const outputs = artifactIds.map(id => f.repository.findById(id)!)
    expect(outputs.map(file => file.relativePath)).toEqual(['report.txt', 'report.txt'])
    expect(outputs[0]!.directoryRoot).not.toBe(outputs[1]!.directoryRoot)
    const restarted = new ArtifactService({ repository: f.repository })
    for (const [index, file] of outputs.entries()) {
      const { bytes } = await restarted.materializeConversationArtifact(options.conversationId, file.id)
      expect(bytes).toEqual(index ? second : first)
      expect(await readdir(file.directoryRoot)).toEqual(['report.txt'])
    }
    expect(await readFile(decoy, 'utf8')).toBe('host only')
    await restarted.dispose()
  })

  it('rejects generated snapshot paths, out-of-bounds and incomplete streams without retaining failed files', async () => {
    const f = await createFixture()
    const paths = new BuddyDataPaths(f.root)
    const conversationId = 'conversation-1'
    const publish = (name: string, size: number, task = conversationId) => f.service.registerGeneratedSnapshot({
      conversationId: task,
      name,
      size,
      signal: new AbortController().signal,
      assertCurrent: async () => {},
      bytes: (async function* () {
        yield Uint8Array.of(0, 1)
        yield Uint8Array.of(255)
      })(),
    })
    for (const name of ['../escape.txt', '/tmp/invalid', 'C:\\invalid', 'NUL.txt'])
      await expect(publish(name, 3)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
    for (const size of [-1, 1.5, 64 * 1024 * 1024 + 1, 2])
      await expect(publish('report.bin', size)).rejects.toMatchObject({ code: 'ARTIFACT_SIZE_LIMIT' })
    await expect(publish('report.bin', 64 * 1024 * 1024)).rejects.toMatchObject({ code: 'FILE_CHANGED' })
    expect(await readdir(paths.conversationArtifactsDirectory(conversationId))).toEqual([])
    await expect(publish('report.bin', 3, 'deleted-task')).rejects.toMatchObject({ receipt: { stage: 'catalogue', written: 1, artifactIds: [] } })
    expect(await readdir(paths.conversationArtifactsDirectory('deleted-task'))).toEqual([])
    expect(f.repository.listForConversation(conversationId)).toEqual([])
  })

  it('cleans only uncommitted snapshots when part of the catalogue was saved', async () => {
    const f = await createFixture()
    const paths = new BuddyDataPaths(f.root)
    const conversationId = 'conversation-1'
    const service = new ArtifactService({ paths, repository: { ...f.repository, save(record) {
      if (record.name === 'second.txt')
        throw new Error('storage failed')
      return f.repository.save(record)
    } } })
    try {
      await expect(service.presentLinuxOutputs({ conversationId, paths: ['first.txt', 'second.txt'], workspace: { bytes: async path => Buffer.from(path) } })).rejects.toMatchObject({ receipt: { stage: 'catalogue', written: 2, artifactIds: [expect.any(String)] } })
      const records = f.repository.listForConversation(conversationId)
      expect(records).toHaveLength(1)
      expect(await readFile(records[0]!.currentPath, 'utf8')).toBe('first.txt')
      expect(await readdir(paths.conversationArtifactsDirectory(conversationId))).toEqual([`linux-${records[0]!.directoryGrantId}`])
    }
    finally { await service.dispose() }
  })

  it('rejects unsafe names, limits and interrupted batches before publishing, and blocks redirected storage', async () => {
    const f = await createFixture()
    const conversationId = 'conversation-1'
    const paths = new BuddyDataPaths(f.root)
    const controller = new AbortController()
    const request = {
      conversationId,
      signal: controller.signal,
      paths: ['report.txt'],
      workspace: { bytes: async () => Buffer.from('snapshot') },
    }
    for (const path of ['.', '..', 'report.txt:stream', 'folder\\file', 'NUL.txt'])
      await expect(f.service.presentLinuxOutputs({ ...request, paths: [path] })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
    await expect(f.service.presentLinuxOutputs({ ...request, paths: ['first', 'second'], workspace: { bytes: async path => path === 'first' ? Buffer.alloc(BUDDY_ARTIFACT_TOTAL_BYTES_LIMIT) : Buffer.from('overflow') } })).rejects.toMatchObject({ code: 'FILE_TOO_LARGE' })
    const interrupted = f.service.presentLinuxOutputs({ ...request, workspace: { bytes: async () => {
      controller.abort()
      return Buffer.from('unused')
    } } })
    await expect(interrupted).rejects.toMatchObject({ receipt: { written: 0, artifactIds: [] } })
    await mkdir(paths.conversationDirectory(conversationId), { recursive: true })
    await symlink(f.workspace, paths.conversationArtifactsDirectory(conversationId), 'junction')
    await expect(f.service.presentLinuxOutputs({ ...request, signal: undefined })).rejects.toMatchObject({ code: 'FILE_CHANGED' })
    expect(await readdir(f.workspace)).toEqual([])
    expect(f.repository.listForConversation(conversationId)).toEqual([])
  })
})

describe('artifactService', () => {
  it('generates into missing parents without creating them before submission and preserves numbered PNG outputs', async () => {
    const f = await createFixture()
    const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAFElEQVR4AQEJAPb/AAD/AP//AAD/EPgD/UE7EkoAAAAASUVORK5CYII=', 'base64')
    let submissions = 0
    const materials = new ImageGenerationMaterialStore(f.workspace, 'conversation-1')
    const service = new ImageGenerationService({
      writeGeneratedImageMaterial: (image, grants, writeFiles, signal) => materials.write(image, grants, writeFiles, signal),
      conversationId: 'conversation-1',
      cwd: f.workspace,
      grants: f.grants,
      artifactService: f.service,
      attachmentService: { materializeConversationImages: async () => ({ images: [], records: [] }) },
      referenceAccess: { resolve: () => [] },
      imageGenerationGateway: { supports: () => true, generate: async (input) => {
        await expect(readFile(join(f.workspace, 'output'))).rejects.toMatchObject({ code: 'ENOENT' })
        await input.onSubmitting?.()
        submissions++
        return { images: [{ bytes, mimeType: 'image/png' }, { bytes, mimeType: 'image/png' }], responseId: 'response-1' }
      } },
    })
    try {
      const result = await service.generate({ outputPath: 'output/nested/heart', prompt: 'Create' }, { provider: 'fixture', id: 'fixture' } as Model<'openai-responses'>, new AbortController().signal, f.grants, f.writeFiles)
      const paths = ['heart.png', 'heart-2.png'].map(name => join(f.workspace, 'output', 'nested', name))
      expect(submissions).toBe(1)
      expect(result.outputs.map(output => output.path)).toEqual(paths)
      expect(result.artifactIds).toHaveLength(2)
      expect(f.repository.listForConversation('conversation-1').map(record => record.currentPath).sort()).toEqual([...paths].sort())
      for (const path of paths)
        expect(await readFile(path)).toEqual(bytes)
    }
    finally {
      await service.dispose()
    }
  })

  it('keeps delivered files and extensionless image MIME readable after grant revocation and service recreation without granting new outputs', async () => {
    const f = await createFixture()
    const conversationGrants = createConversationDirectoryGrantRepository(f.database)
    conversationGrants.grant({ conversationId: 'conversation-1', id: 'workspace-1', root: f.workspace, canonicalRoot: f.workspace, createdAt: '2026-08-27T00:00:00.000Z' })
    const paths = ['preview', 'report.txt', 'index.html'].map(name => join(f.workspace, name))
    await writeFile(paths[0]!, 'image')
    await writeFile(paths[1]!, 'delivered text')
    await writeFile(paths[2]!, '<h1>Delivered</h1>')
    const records = await f.service.presentOutputs({ conversationId: 'conversation-1', cwd: f.workspace, grants: [{ ...f.grants[0]!, grantId: 'run:finished:call:0' }], paths })
    f.repository.save({ ...records[0]!, mimeType: 'image/png' })
    conversationGrants.revokeAll('conversation-1', '2026-08-28T00:00:00.000Z')
    const service = new ArtifactService({ repository: f.repository })
    await expect(service.resolveMedia(records[0]!.id)).resolves.toMatchObject({ path: paths[0], mimeType: 'image/png' })
    await expect(service.locate(records[0]!.id)).resolves.toEqual({ path: paths[0], kind: 'file' })
    await expect(service.readText(records[1]!.id)).resolves.toMatchObject({ text: 'delivered text' })
    await expect(service.resolveBrowserEntry('conversation-1', records[2]!.id)).resolves.toEqual({ entryPath: paths[2], rootPath: f.workspace })
    await expect(service.resolveBrowserEntry('another-conversation', records[2]!.id)).rejects.toMatchObject({ code: 'ARTIFACT_NOT_FOUND' })
    await expect(service.presentOutputs({ conversationId: 'conversation-1', cwd: f.workspace, grants: [], paths: [paths[1]!] })).rejects.toMatchObject({ code: 'PATH_OUTSIDE_GRANTED_DIRECTORY' })
    for (const path of paths) await rm(path)
    await expect(service.resolveMedia(records[0]!.id)).rejects.toMatchObject({ code: 'FILE_NOT_FOUND' })
    await expect(service.locate(records[0]!.id)).rejects.toMatchObject({ code: 'FILE_NOT_FOUND' })
    await expect(service.readText(records[1]!.id)).rejects.toMatchObject({ code: 'FILE_NOT_FOUND' })
    await expect(service.resolveBrowserEntry('conversation-1', records[2]!.id)).rejects.toMatchObject({ code: 'FILE_NOT_FOUND' })
    await service.dispose()
  })

  it('bounds text by current bytes rather than publication metadata and rejects non-text content', async () => {
    const f = await createFixture()
    const path = join(f.workspace, 'report.txt')
    await writeFile(path, 'small')
    const [record] = await f.service.presentOutputs({ conversationId: 'conversation-1', cwd: f.workspace, grants: f.grants, paths: [path] })
    await writeFile(path, Buffer.alloc(BUDDY_ARTIFACT_TEXT_BYTES_LIMIT + 1, 65))
    await expect(f.service.readText(record!.id)).rejects.toMatchObject({ code: 'FILE_TOO_LARGE' })
    await f.service.presentOutputs({ conversationId: 'conversation-1', cwd: f.workspace, grants: f.grants, paths: [path] })
    await writeFile(path, 'small again')
    await expect(f.service.readText(record!.id)).resolves.toMatchObject({ text: 'small again' })
    await writeFile(path, Buffer.from([0xFF]))
    await expect(f.service.readText(record!.id)).rejects.toMatchObject({ code: 'FILE_UNSUPPORTED' })
    await rm(path)
    await mkdir(path)
    await expect(f.service.readText(record!.id)).rejects.toMatchObject({ code: 'FILE_UNSUPPORTED' })
  })

  it.each(['public.pem', '.env'])('does not infer secrets from an authorized output name: %s', async (name) => {
    const f = await createFixture()
    const path = join(f.workspace, name)
    await writeFile(path, 'synthetic public fixture')
    const [record] = await f.service.presentOutputs({ conversationId: 'conversation-1', cwd: f.workspace, grants: f.grants, paths: [path] })
    await expect(f.service.locate(record!.id)).resolves.toEqual({ path, kind: 'file' })
  })

  it('refuses generated publication without a controlled file writer', async () => {
    const f = await createFixture()
    const image = join(f.workspace, 'unsafe.png')
    const file = join(f.workspace, 'unsafe.bin')
    await expect(f.service.registerGeneratedImages({ conversationId: 'conversation-1', cwd: f.workspace, grants: f.grants, outputPath: image, sourceArtifactId: null, images: [{ bytes: Uint8Array.of(1), mimeType: 'image/png' }] })).rejects.toMatchObject({ code: 'ARTIFACT_PUBLICATION_FAILED' })
    await expect(f.service.registerGeneratedFile({ conversationId: 'conversation-1', cwd: f.workspace, grants: f.grants, outputPath: file, bytes: Uint8Array.of(1), assertCurrent: () => {} })).rejects.toMatchObject({ code: 'ARTIFACT_PUBLICATION_FAILED' })
    await expect(readFile(image)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('materializes an agent image reference within current execution grants independently of the original publication grant', async () => {
    const fixture = await createFixture()
    const conversationGrants = createConversationDirectoryGrantRepository(fixture.database)
    conversationGrants.grant({ conversationId: 'conversation-1', id: 'workspace-1', root: fixture.workspace, canonicalRoot: fixture.workspace, createdAt: '2026-08-27T00:00:00.000Z' })
    const service = new ArtifactService({ repository: fixture.repository })
    const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAFElEQVR4AQEJAPb/AAD/AP//AAD/EPgD/UE7EkoAAAAASUVORK5CYII=', 'base64')
    const path = join(fixture.workspace, 'reference.png')
    await writeFile(path, bytes)
    const [artifact] = await service.presentOutputs({ conversationId: 'conversation-1', cwd: fixture.workspace, grants: fixture.grants, paths: [path] })
    const access = { cwd: fixture.workspace, grants: fixture.grants }
    await expect(service.materializeConversationImages('conversation-1', [artifact!.id], access)).resolves.toMatchObject({ images: [{ data: bytes.toString('base64'), mimeType: 'image/png' }] })
    await expect(service.materializeConversationImages('conversation-1', [artifact!.id])).rejects.toMatchObject({ code: 'DIRECTORY_NOT_AUTHORIZED' })
    await expect(service.materializeConversationImages('conversation-1', [artifact!.id], { ...access, grants: [] })).rejects.toMatchObject({ code: 'PATH_OUTSIDE_GRANTED_DIRECTORY' })
    const outside = join(fixture.root, 'outside.png')
    await writeFile(outside, bytes)
    await rm(path)
    await symlink(outside, path)
    await expect(service.materializeConversationImages('conversation-1', [artifact!.id], access)).rejects.toThrow()
    await rm(path)
    await writeFile(path, bytes)
    conversationGrants.revokeAll('conversation-1', '2026-08-28T00:00:00.000Z')
    await expect(service.materializeConversationImages('conversation-1', [artifact!.id], access)).resolves.toMatchObject({ images: [{ data: bytes.toString('base64') }] })
  })

  it('preserves requested image order and duplicates while rejecting an invalid, foreign or deleted selection', async () => {
    const { database, grants, service, workspace } = await createFixture()
    const conversationId = 'conversation-1'
    const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAFElEQVR4AQEJAPb/AAD/AP//AAD/EPgD/UE7EkoAAAAASUVORK5CYII=', 'base64')
    const paths = ['first.png', 'second.png', 'notes.txt'].map(file => join(workspace, file))
    for (const path of paths)
      await writeFile(path, path.endsWith('.png') ? bytes : 'not an image')
    const access = { cwd: workspace, grants }
    const [first, second, text] = await service.presentOutputs({ ...access, conversationId, paths })
    const ids = [second!.id, first!.id, second!.id]
    const result = await service.materializeConversationImages(conversationId, ids, access)
    expect(result.records.map(record => record.id)).toEqual(ids)
    expect(result.images).toHaveLength(3)
    await expect(service.materializeConversationImages(conversationId, [], access)).resolves.toEqual({ records: [], images: [] })
    for (const invalid of ['missing', text!.id])
      await expect(service.materializeConversationImages(conversationId, [first!.id, invalid], access)).rejects.toMatchObject({ code: 'ARTIFACT_NOT_FOUND' })
    await expect(service.materializeConversationImages('another', ids, access)).rejects.toMatchObject({ code: 'ARTIFACT_NOT_FOUND' })
    createConversationRepository(database).markDeleted(conversationId, '2026-08-28T00:00:00.000Z')
    await expect(service.materializeConversationImages(conversationId, ids, access)).rejects.toMatchObject({ code: 'ARTIFACT_NOT_FOUND' })
    await service.dispose()
  })

  it('publishes an independent file with a long multibyte name and refuses revoked publication or overwrite', async () => {
    const f = await createFixture()
    const name = `${'文'.repeat(75)}.docx`
    const path = join(f.workspace, 'outputs', name)
    const bytes = Uint8Array.of(80, 75, 3, 4)
    const record = await f.service.registerGeneratedFile({ conversationId: 'conversation-1', cwd: f.workspace, grants: f.grants, outputPath: path, bytes, assertCurrent: () => {} }, f.writeFiles)
    bytes[0] = 0
    expect(await readFile(record.currentPath)).toEqual(Buffer.from([80, 75, 3, 4]))
    expect(f.repository.findById(record.id)).toMatchObject({ name, conversationId: 'conversation-1', sizeBytes: 4 })
    let current = true
    const revokeBeforeWrite: CapturedFileWriter = (paths, write) => f.writeFiles(paths, publish => write((input) => {
      current = false
      return publish(input)
    }))
    const revoked = join(f.workspace, 'outputs', 'revoked.docx')
    await expect(f.service.registerGeneratedFile({ conversationId: 'conversation-1', cwd: f.workspace, grants: f.grants, outputPath: revoked, bytes, assertCurrent: () => {
      if (!current)
        throw new Error('revoked')
    } }, revokeBeforeWrite)).rejects.toMatchObject({ receipt: { outcome: 'partial', written: 0, unconfirmedWrites: 1, artifactIds: [] } })
    await expect(readFile(revoked)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(f.repository.listForConversation('conversation-1')).toHaveLength(1)
    await expect(f.service.registerGeneratedFile({ conversationId: 'conversation-1', cwd: f.workspace, grants: f.grants, outputPath: path, bytes, assertCurrent: () => {} }, f.writeFiles)).rejects.toThrow()
    expect(await readFile(path)).toEqual(Buffer.from([80, 75, 3, 4]))
  })

  it('retains a partial receipt when native publication applies before its response is lost', async () => {
    const f = await createFixture()
    const path = join(f.workspace, 'applied.bin')
    const bytes = Uint8Array.of(0, 1, 2)
    const lostResponse: CapturedFileWriter = (paths, write) => f.writeFiles(paths, publish => write(async (input) => {
      await publish(input)
      throw new Error('PUBLICATION_RESPONSE_LOST')
    }))
    await expect(f.service.registerGeneratedFile({ conversationId: 'conversation-1', cwd: f.workspace, grants: f.grants, outputPath: path, bytes, assertCurrent: () => {} }, lostResponse)).rejects.toMatchObject({ receipt: { outcome: 'partial', written: 0, unconfirmedWrites: 1, artifactIds: [], stage: 'file' } })
    expect(await readFile(path)).toEqual(Buffer.from(bytes))
    expect(f.repository.listForConversation('conversation-1')).toEqual([])
  })

  it('opens the current file at the delivered path without accepting deleted owners', async () => {
    const fixture = await createFixture()
    const workspace = fixture.workspace
    const service = new ArtifactService({ repository: fixture.repository })
    const path = join(workspace, 'video.webm')
    await writeFile(path, 'media')
    const [artifact] = await service.presentOutputs({ conversationId: 'conversation-1', cwd: workspace, grants: [{ root: workspace, canonicalRoot: workspace, grantId: 'conversation-1', kind: 'workspace' }], paths: [path] })
    expect(await service.resolveMedia(artifact!.id)).toMatchObject({ path, mimeType: 'video/webm' })
    const outside = join(fixture.root, 'private.webm')
    await writeFile(outside, 'private')
    await rm(path)
    await symlink(outside, path)
    await expect(service.resolveMedia(artifact!.id)).rejects.toMatchObject({ code: 'FILE_CHANGED' })
    await expect(service.locate(artifact!.id)).rejects.toMatchObject({ code: 'FILE_CHANGED' })
    await rm(path)
    await writeFile(path, 'media')
    createConversationRepository(fixture.database).markDeleted('conversation-1', '2026-08-28T00:00:00.000Z')
    await expect(service.resolveMedia(artifact!.id)).rejects.toMatchObject({ code: 'ARTIFACT_NOT_FOUND' })
  })

  it('resolves only images published within the viewing branch and its inherited history', async () => {
    const fixture = await createFixture()
    const imagePath = join(fixture.workspace, 'screenshot.png')
    const textPath = join(fixture.workspace, 'note.txt')
    await writeFile(imagePath, Uint8Array.of(137, 80, 78, 71))
    await writeFile(textPath, 'note')
    const grants = [{ root: fixture.workspace, canonicalRoot: fixture.workspace, grantId: 'run:run-1:call-1:0', kind: 'granted' as const }]
    const [image, text] = await fixture.service.presentOutputs({ conversationId: 'conversation-1', cwd: fixture.workspace, grants, paths: [imagePath, textPath] })
    const conversationId = 'conversation-1'
    const branchId = 'branch-1'
    const createdAt = '2026-08-27T01:00:00.000Z'
    const conversations = createConversationRepository(fixture.database)
    createRunRepository(fixture.database).create({ id: 'run-1', conversationId, branchId, triggeringMessageId: 'before', provider: 'fixture', model: 'fixture', purpose: 'chat', status: 'completed', piSessionFile: null, approvalPolicy: 'policy', executionProfile: 'workspace_write', startedAt: createdAt })
    const fork = (id: string) => {
      conversations.createMessage({ id, conversationId, branchId, runId: 'run-1', role: 'assistant', content: { text: id }, createdAt })
      conversations.createBranch({ id: `fork-${id}`, conversationId, parentBranchId: branchId, forkedFromMessageId: id, createdAt, activate: false })
    }
    const read = (branch: string) => fixture.service.resolveInlineImage(conversationId, branch, image!.id)
    await expect(read(branchId)).rejects.toMatchObject({ code: 'ARTIFACT_NOT_FOUND' })
    fork('before')
    new RunEventProjector(fixture.database).project([{ type: 'output.produced', runId: 'run-1', sequence: 1, createdAt, payload: { artifactIds: [image!.id, text!.id], sourceToolName: 'lexora_output_present', sourceToolCallId: 'call' } }])
    fork('after')
    await expect(read(branchId)).resolves.toMatchObject({ path: imagePath, mimeType: 'image/png' })
    await expect(read('missing-branch')).rejects.toMatchObject({ code: 'ARTIFACT_NOT_FOUND' })
    await expect(read('fork-before')).rejects.toMatchObject({ code: 'ARTIFACT_NOT_FOUND' })
    await expect(read('fork-after')).resolves.toMatchObject({ path: imagePath })
    await expect(fixture.service.resolveInlineImage('another-conversation', branchId, image!.id)).rejects.toMatchObject({ code: 'ARTIFACT_NOT_FOUND' })
    await expect(fixture.service.resolveInlineImage(conversationId, branchId, text!.id)).rejects.toMatchObject({ code: 'FILE_UNSUPPORTED' })
    await rm(imagePath)
    await expect(read(branchId)).rejects.toMatchObject({ code: 'FILE_NOT_FOUND' })
  })

  it('retains written files and committed catalogue rows when a later row fails', async () => {
    const fixture = await createFixture()
    let saves = 0
    const service = new ArtifactService({ repository: { ...fixture.repository, save(record) {
      if (++saves === 2)
        throw new Error('private storage detail')
      return fixture.repository.save(record)
    } }, onListenerError: () => {} })
    const events: ArtifactEvent[] = []
    service.onDidChange(() => {
      throw new Error('observer detail')
    })
    service.onDidChange(event => events.push(event))
    await expect(service.registerGeneratedImages({ conversationId: 'conversation-1', cwd: fixture.workspace, grants: fixture.grants, outputPath: 'result.png', sourceArtifactId: null, images: [{ bytes: Uint8Array.of(1), mimeType: 'image/png' }, { bytes: Uint8Array.of(2), mimeType: 'image/png' }] }, fixture.writeFiles)).rejects.toMatchObject({ receipt: { outcome: 'partial', written: 2, unconfirmedWrites: 0, stage: 'catalogue', artifactIds: [expect.any(String)] } })
    expect(events.map(event => event.kind)).toEqual(['file-written', 'file-written', 'catalogue-committed', 'batch-settled'])
    const receipt = events.at(-1)!.receipt
    expect(fixture.repository.listForConversation('conversation-1').map(record => record.id)).toEqual(receipt.artifactIds)
    expect(await readFile(join(fixture.workspace, 'result.png'))).toEqual(Buffer.from([1]))
    expect(await readFile(join(fixture.workspace, 'result-2.png'))).toEqual(Buffer.from([2]))
    expect(JSON.stringify(events)).not.toContain(fixture.workspace)
    expect(JSON.stringify(events)).not.toContain('private storage detail')
    await service.dispose()
  })

  it('reports an unsuccessful file write separately from confirmed writes', async () => {
    const fixture = await createFixture()
    await mkdir(join(fixture.workspace, 'result-2.png'))
    await expect(fixture.service.registerGeneratedImages({ conversationId: 'conversation-1', cwd: fixture.workspace, grants: fixture.grants, outputPath: 'result.png', sourceArtifactId: null, images: [{ bytes: Uint8Array.of(1), mimeType: 'image/png' }, { bytes: Uint8Array.of(2), mimeType: 'image/png' }] }, fixture.writeFiles)).rejects.toMatchObject({ receipt: { outcome: 'partial', written: 1, unconfirmedWrites: 1, artifactIds: [], stage: 'file' } })
    expect(await readFile(join(fixture.workspace, 'result.png'))).toEqual(Buffer.from([1]))
    expect(fixture.repository.listForConversation('conversation-1')).toEqual([])
  })

  it('isolates accepted bytes and grants and drains their publication before disposal', async () => {
    const fixture = await createFixture()
    const bytes = Uint8Array.of(1, 2, 3)
    const events: ArtifactEvent[] = []
    fixture.service.onDidChange(event => events.push(event))
    const pending = fixture.service.registerGeneratedImages({ conversationId: 'conversation-1', cwd: fixture.workspace, grants: fixture.grants, outputPath: 'result.png', sourceArtifactId: null, images: [{ bytes, mimeType: 'image/png' }] }, fixture.writeFiles)
    bytes.fill(9)
    fixture.grants[0]!.canonicalRoot = fixture.root
    fixture.grants.length = 0
    const stopping = fixture.service.dispose()
    const [artifact] = await pending
    await stopping
    expect(await readFile(artifact!.currentPath)).toEqual(Buffer.from([1, 2, 3]))
    expect(events.at(-1)).toMatchObject({ kind: 'batch-settled', receipt: { outcome: 'completed', written: 1, artifactIds: [artifact!.id] } })
    await expect(fixture.service.presentOutputs({ conversationId: 'conversation-1', cwd: fixture.workspace, grants: [], paths: [artifact!.currentPath] })).rejects.toMatchObject({ code: 'ARTIFACT_SERVICE_STOPPED' })
  })

  it('presents only explicitly selected, authorized files and directories as separate outputs', async () => {
    const fixture = await createFixture()
    const directoryPath = join(fixture.workspace, 'site')
    const filePath = join(directoryPath, 'index.html')
    await mkdir(directoryPath)
    await writeFile(filePath, '<h1>Hello</h1>')

    const artifacts = await fixture.service.presentOutputs({
      conversationId: 'conversation-1',
      cwd: fixture.workspace,
      grants: fixture.grants,
      paths: [filePath, directoryPath],
    })

    expect(artifacts).toEqual([
      expect.objectContaining({
        currentPath: filePath,
        kind: 'file',
        mimeType: 'text/html',
        name: 'index.html',
        relativePath: 'site/index.html',
        sizeBytes: Buffer.byteLength('<h1>Hello</h1>'),
      }),
      expect.objectContaining({
        currentPath: directoryPath,
        kind: 'directory',
        mimeType: 'inode/directory',
        name: 'site',
        relativePath: 'site',
        sizeBytes: 0,
      }),
    ])
    const sourcePath = join(fixture.root, 'outside.svg')
    await writeFile(sourcePath, '<svg></svg>')
    await expect(fixture.service.presentOutputs({
      conversationId: 'conversation-1',
      cwd: fixture.workspace,
      grants: fixture.grants,
      paths: [sourcePath],
    })).rejects.toMatchObject({ code: 'PATH_OUTSIDE_GRANTED_DIRECTORY' })
    expect(fixture.service.listRecentArtifactLocations('conversation-1')).toHaveLength(2)
  })

  it('reads legacy Markdown non-destructively and reports missing files', async () => {
    const fixture = await createFixture()
    const directory = join(fixture.workspace, 'reports')
    const path = join(directory, 'REPORT.MD')
    const text = '# Route plan\n\n| Stop | Distance |\n| --- | --- |\n| Riverside | 20 km |\n'
    await mkdir(directory)
    await writeFile(path, text)
    const [artifact] = await fixture.service.presentOutputs({
      conversationId: 'conversation-1',
      cwd: fixture.workspace,
      grants: fixture.grants,
      paths: [path],
    })
    fixture.database.prepare('UPDATE artifacts SET mime_type = ? WHERE id = ?').run('application/octet-stream', artifact!.id)
    await expect(fixture.service.readText(artifact!.id)).resolves.toEqual({ artifactId: artifact!.id, language: 'markdown', text })
    expect(fixture.repository.findVisibleById(artifact!.id)?.mimeType).toBe('application/octet-stream')
    await expect(readFile(path, 'utf8')).resolves.toBe(text)
    await rm(path)
    await expect(fixture.service.readText(artifact!.id)).rejects.toMatchObject({ code: 'FILE_NOT_FOUND' })
    await rm(directory, { recursive: true })
    await writeFile(directory, 'not a directory')
    await expect(fixture.service.readText(artifact!.id)).rejects.toMatchObject({ code: 'FILE_NOT_FOUND' })
  })

  it('writes and updates generated images without deleting files when their conversation is hidden', async () => {
    const fixture = await createFixture()
    const first = await fixture.service.registerGeneratedImages({
      conversationId: 'conversation-1',
      cwd: fixture.workspace,
      grants: fixture.grants,
      images: [
        { bytes: Uint8Array.from([1, 2, 3]), mimeType: 'image/png' },
        { bytes: Uint8Array.from([4, 5, 6]), mimeType: 'image/png' },
      ],
      outputPath: 'images/avatar.png',
      sourceArtifactId: null,
    }, fixture.writeFiles)

    expect(first.map(artifact => artifact.relativePath)).toEqual([
      'images/avatar.png',
      'images/avatar-2.png',
    ])
    await expect(readFile(join(fixture.workspace, 'images', 'avatar.png')))
      .resolves
      .toEqual(Buffer.from([1, 2, 3]))

    const [updated] = await fixture.service.registerGeneratedImages({
      conversationId: 'conversation-1',
      cwd: fixture.workspace,
      grants: fixture.grants,
      images: [{ bytes: Uint8Array.from([7, 8, 9]), mimeType: 'image/png' }],
      outputPath: 'images/avatar.png',
      sourceArtifactId: first[0]!.id,
    }, fixture.writeFiles)

    expect(updated!.id).toBe(first[0]!.id)
    expect(updated!.sourceArtifactId).toBeNull()
    createConversationRepository(fixture.database).markDeleted(
      'conversation-1',
      '2026-08-27T00:00:00.000Z',
    )

    expect(fixture.repository.findVisibleById(updated!.id)).toBeNull()
    await expect(fixture.service.resolvePreview(updated!.id))
      .rejects
      .toMatchObject({ code: 'ARTIFACT_NOT_FOUND' })
    await expect(readFile(join(fixture.workspace, 'images', 'avatar.png')))
      .resolves
      .toEqual(Buffer.from([7, 8, 9]))
  })

  it('accepts multi-character output paths without schema patterns and rejects whitespace-only paths at runtime', async () => {
    expect((outputPresentParameters.properties.paths.items as { pattern?: string }).pattern).toBeUndefined()
    expect(isOutputPresentToolInput({ paths: ['D:\\my outputs\\frame 1.png', '/tmp/frame 2.png'] })).toBe(true)
    expect(isOutputPresentToolInput({ paths: ['   '] })).toBe(false)
    expect(classifyOutputPresentTool({ input: { paths: ['   '] }, toolName: 'lexora_output_present' })).toEqual({ blocked: true, reason: 'VALIDATION_FAILED' })

    let tool: { execute: (id: string, params: unknown) => Promise<{ details: unknown }> } | undefined
    const presentOutputs = async () => {
      throw new Error('should not be called')
    }
    createOutputPresentationExtension({
      artifactService: { presentOutputs },
      conversationId: 'conversation-1',
      cwd: '/workspace',
      getRunId: () => 'run-1',
      grants: [],
    }).factory({
      on() {},
      registerTool(registered: typeof tool) {
        tool = registered
      },
    } as never)

    await expect(tool!.execute('call-1', { paths: ['   '] })).resolves.toMatchObject({
      details: { artifactIds: [], code: 'VALIDATION_FAILED' },
    })
  })
})

async function createFixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lexora-buddy-artifact-')))
  directories.push(root)
  const workspacePath = join(root, 'workspace')
  await mkdir(workspacePath)
  const workspace = await realpath(workspacePath)
  const database = openBuddyDatabase({ databasePath: ':memory:' })
  databases.push(database)
  createConversationRepository(database).create({
    id: 'conversation-1',
    branchId: 'branch-1',
    spaceId: null,
    title: 'Conversation',
    approvalPolicy: 'policy',
    executionProfile: 'workspace_write',
    createdAt: '2026-08-27T00:00:00.000Z',
  })
  const repository = createArtifactRepository(database)
  const publication = createArtifactPublicationFixture(root)
  publications.push(publication)
  const grants: DirectoryGrant[] = [{
    canonicalRoot: workspace,
    grantId: 'workspace-1',
    kind: 'workspace' as const,
    root: workspace,
  }]
  return {
    database,
    grants,
    repository,
    writeFiles: publication.writeFiles,
    root,
    service: new ArtifactService({ repository, paths: new BuddyDataPaths(root) }),
    workspace,
  }
}

function createArtifactPublicationFixture(root: string) {
  const signal = new AbortController().signal
  const engine = new NativeFileEngine(join(root, 'file-journal'))
  const files = new FileResourceCoordinator(engine)
  const mutations = new MutationCoordinator({ resources: files })
  const writeFiles: CapturedFileWriter = (paths, write) => files.withStagingDirectory(async (stagingDirectory) => {
    const claims = await files.fileWriteClaims(paths)
    const lease = await mutations.acquire({ runId: 'publication-test', invocationId: randomUUID(), lifetime: 'runtime', claims: [...claims, { kind: 'tree', canonicalPath: stagingDirectory }], signal })
    try {
      await write(input => files.writeFile(lease.invocationId, stagingDirectory, input, signal))
    }
    finally {
      await lease.release()
    }
  })
  return { writeFiles, async dispose() {
    await mutations.dispose()
    await engine.dispose()
  } }
}
