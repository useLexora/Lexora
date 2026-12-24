import type { DatabaseSync } from 'node:sqlite'
import { Buffer } from 'node:buffer'
import { mkdir, mkdtemp, readdir, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, normalize, sep } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { createAttachmentRepository } from '../../storage/attachmentRepository'
import { BuddyDataPaths } from '../../storage/BuddyDataPaths'
import { openBuddyDatabase } from '../../storage/database'
import { AttachmentService } from '../AttachmentService'

const databases: DatabaseSync[] = []
const directories: string[] = []

afterEach(async () => {
  for (const database of databases.splice(0))
    database.close()
  await Promise.all(directories.splice(0).map(path => rm(path, { force: true, recursive: true })))
})

describe('attachment ownership', () => {
  it('stages a draft snapshot under the destination message and can roll it back', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lexora-buddy-input-'))
    directories.push(root)
    const database = openBuddyDatabase({ databasePath: ':memory:' })
    databases.push(database)
    const paths = new BuddyDataPaths(root)
    const service = new AttachmentService({
      paths,
      repository: createAttachmentRepository(database),
    })
    const [attachment] = await service.registerUploads('draft-1', [{
      bytes: Uint8Array.from([1, 2, 3]),
      mimeType: 'image/png',
      name: 'source.png',
    }])

    const staged = await service.prepareMessageAttachments({
      attachmentIds: [attachment!.id],
      conversationId: 'conversation-1',
      draftId: 'draft-1',
      messageId: 'message-1',
    })

    expect(attachment).toMatchObject({ draftId: 'draft-1', messageId: null })
    expect(attachment!.storedPath.startsWith(paths.draftAttachments('draft-1'))).toBe(true)

    expect(staged.bindings).toEqual([
      expect.objectContaining({
        id: attachment!.id,
        messageId: 'message-1',
        storedPath: expect.stringContaining('/conversations/conversation-1/inputs/message-1/'),
      }),
    ])
    await expect(readFile(staged.bindings[0]!.storedPath)).resolves.toEqual(Buffer.from([1, 2, 3]))

    await staged.rollback()

    await expect(readFile(staged.bindings[0]!.storedPath)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(attachment!.storedPath)).resolves.toEqual(Buffer.from([1, 2, 3]))
  })

  it('rechecks normalized ownership across connections before publishing or removing staged files without startup reconciliation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lexora-attachment-paths-'))
    directories.push(root)
    const databasePath = join(root, 'test.sqlite3')
    const database = openBuddyDatabase({ databasePath })
    databases.push(database)
    const other = openBuddyDatabase({ databasePath })
    databases.push(other)
    const paths = new BuddyDataPaths(root)
    const repository = createAttachmentRepository(database)
    const writer = createAttachmentRepository(other)
    const service = new AttachmentService({ paths, repository })
    const [record] = await service.registerUploads('draft', [{ name: 'file.txt', mimeType: 'text/plain', bytes: Uint8Array.of(42) }])
    const input = { attachmentIds: [record!.id], conversationId: 'task', draftId: 'draft', messageId: 'question' }
    const directory = paths.messageInputs(input.conversationId, input.messageId)
    const name = `${record!.id}.txt`
    const target = join(directory, name)
    const claim = (storedPath: string) => writer.create({ ...record!, draftId: 'other', id: 'independent-owner', storedPath })
    for (const spelling of [`${directory}${sep}${sep}${name}`, `${target}${sep}.`, `${target}${sep}sub${sep}..`]) {
      claim(spelling)
      await expect(service.prepareMessageAttachments(input)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
      expect(writer.removeDraft('independent-owner')).toBe(true)
    }
    const prepared = await service.prepareMessageAttachments(input)
    expect(prepared.bindings[0]!.storedPath).toBe(target)
    await service.releaseDraft(input.draftId)
    expect(repository.findById(record!.id)?.draftId).toBe('draft')
    claim(`${dirname(target)}${sep}sub${sep}..${sep}${name}`)
    await prepared.rollback()
    expect(await readFile(target)).toEqual(Buffer.from([42]))
    expect(normalize(writer.findById('independent-owner')!.storedPath)).toBe(target)
    await service.releaseDraft(input.draftId)
    expect(repository.findById(record!.id)).toBeNull()
    expect(await readFile(target)).toEqual(Buffer.from([42]))
    await service.dispose()
  })

  it('matches stored path ownership with the host normalization rules, including relative paths and trailing separators', () => {
    const database = openBuddyDatabase({ databasePath: ':memory:' })
    databases.push(database)
    const repository = createAttachmentRepository(database)
    const paths = ['relative/sub/../image.png', '/archive/a//b/', '/archive/./photo.png', 'C:/Files/../Media/Case.png', String.raw`\\server\share\draft\..\image.png`]
    for (const [index, storedPath] of paths.entries()) {
      repository.create({ id: `old-${index}`, conversationId: null, draftId: 'legacy', messageId: null, storedPath, name: 'image.png', mimeType: 'image/png', sizeBytes: 1, createdAt: '2026-08-01' })
    }
    const normalized = new Set(paths.map(path => normalize(path)))
    for (const candidate of [...normalized, '/archive/a/b', '/archive/photo.png/', 'C:/Media/case.png', 'relative/image.png']) {
      const key = normalize(candidate)
      expect(repository.ownedStoredPaths([candidate])).toEqual(new Set(normalized.has(key) ? [key] : []))
    }
  })

  it('does not overwrite or roll back paths claimed by another owner between two publications', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lexora-attachment-claims-'))
    directories.push(root)
    const database = openBuddyDatabase({ databasePath: ':memory:' })
    databases.push(database)
    const paths = new BuddyDataPaths(root)
    const service = new AttachmentService({ paths, repository: createAttachmentRepository(database) })
    const writer = createAttachmentRepository(database)
    const records = await service.registerUploads('draft', ['one', 'two'].map(name => ({ name: `${name}.txt`, mimeType: 'text/plain', bytes: Buffer.from(name) })))
    const directory = paths.messageInputs('task', 'question')
    const [first, second] = records.map(record => join(directory, `${record.id}.txt`))
    await mkdir(directory, { recursive: true })
    await writeFile(second!, 'reserved')
    service.onDidChange((change) => {
      if (change.kind !== 'file-published')
        return
      for (const record of records) {
        writer.create({ ...record, draftId: 'other', id: `claimed-${record.id}`, storedPath: `${directory}${sep}.${sep}${record.id}.txt` })
      }
    })
    await expect(service.prepareMessageAttachments({ attachmentIds: records.map(record => record.id), conversationId: 'task', draftId: 'draft', messageId: 'question' })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
    expect(await readFile(first!, 'utf8')).toBe('one')
    expect(await readFile(second!, 'utf8')).toBe('reserved')
    await service.releaseDraft('draft')
    expect(writer.listIdsForDraft('draft')).toEqual([])
    expect(writer.listIdsForDraft('other')).toHaveLength(2)
    await service.dispose()
  })

  it('preserves empty directories while a staged copy is leased or an attachment record still points there', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lexora-buddy-draft-lease-'))
    directories.push(root)
    const database = openBuddyDatabase({ databasePath: ':memory:' })
    databases.push(database)
    const paths = new BuddyDataPaths(root)
    const service = new AttachmentService({ paths, repository: createAttachmentRepository(database) })
    const [record] = await service.registerUploads('source', [{ bytes: Uint8Array.of(1), mimeType: 'text/plain', name: 'source.txt' }])
    const copy = await service.prepareDraftCopy({ sourceDraftId: 'source', targetDraftId: 'target', attachmentIds: [record!.id] })
    await unlink(copy.records[0]!.storedPath)
    await unlink(record!.storedPath)
    database.prepare('UPDATE attachments SET draft_id = ? WHERE id = ?').run('queue-id', record!.id)

    await service.reconcileStorage()
    expect(await readdir(paths.draftAttachments('source'))).toEqual([])
    expect(await readdir(paths.draftAttachments('target'))).toEqual([])
    await copy.rollback()
    await service.reconcileStorage()
    await expect(readdir(paths.draftAttachments('target'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readdir(paths.draftAttachments('source'))).toEqual([])
  })

  it('removes unpublished files while preserving and reporting database-owned files', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lexora-buddy-reconcile-'))
    directories.push(root)
    const database = openBuddyDatabase({ databasePath: ':memory:' })
    databases.push(database)
    const paths = new BuddyDataPaths(root)
    const service = new AttachmentService({
      paths,
      repository: createAttachmentRepository(database),
    })
    const [available, missing, damaged] = await service.registerUploads('draft-1', [
      { bytes: Uint8Array.of(1), mimeType: 'text/plain', name: 'available.txt' },
      { bytes: Uint8Array.of(2), mimeType: 'text/plain', name: 'missing.txt' },
      { bytes: Uint8Array.of(3), mimeType: 'text/plain', name: 'damaged.txt' },
    ])
    await unlink(missing!.storedPath)
    await writeFile(damaged!.storedPath, Uint8Array.of(3, 4))
    const orphanDirectory = paths.draftAttachments('orphan-draft')
    await mkdir(orphanDirectory, { recursive: true })
    await Promise.all([
      writeFile(join(orphanDirectory, 'orphan.txt'), 'orphan'),
      writeFile(join(orphanDirectory, 'interrupted.txt.part'), 'partial'),
    ])

    const receipt = await service.reconcileStorage()

    expect(receipt).toEqual({
      invalidAttachmentIds: [damaged!.id],
      missingAttachmentIds: [missing!.id],
      removedOrphanFiles: 2,
    })
    await expect(readFile(available!.storedPath)).resolves.toEqual(Buffer.from([1]))
    await expect(readdir(orphanDirectory)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
