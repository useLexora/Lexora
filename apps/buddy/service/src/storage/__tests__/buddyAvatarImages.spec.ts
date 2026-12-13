import { Buffer } from 'node:buffer'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it } from 'vitest'
import { BUDDY_AVATAR_GALLERY_LIMIT } from '../../../../shared/buddies/buddyApi'
import { buddySettingsSchema } from '../../../../shared/buddies/buddySettings'
import { BuddiesService } from '../../buddies/BuddiesService'
import { ProductBuddyAvatars } from '../../productProtocol/ProductBuddyAvatars'
import { mergeBackupDatabase, selectBackupDatabase } from '../backupDatabase'
import { createBuddyRepository } from '../buddyRepository'
import { createConversationRepository } from '../conversationRepository'
import { openBuddySqliteDatabase } from '../database'
import { BUDDY_SCHEMA_MIGRATIONS } from '../schema'
import { rewriteIsolatedSnapshotDatabase } from '../snapshotDatabase'

const homes: string[] = []
const databases: DatabaseSync[] = []
function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'buddy-avatar-'))
  homes.push(home)
  const databasePath = join(home, 'buddy.sqlite3')
  function open() {
    const db = openBuddySqliteDatabase({ databasePath })
    databases.push(db)
    return db
  }
  return { databasePath, open }
}
afterEach(() => {
  for (const db of databases.splice(0)) {
    if (db.isOpen)
      db.close()
  }
  for (const home of homes.splice(0))
    rmSync(home, { recursive: true, force: true })
})
function avatar(index: number) {
  return `data:image/png;base64,${Buffer.from([1, 2, index]).toString('base64')}`
}

function avatarUrl(image: ReturnType<ReturnType<typeof createBuddyRepository>['readAvatar']>) {
  return image && `data:${image.mimeType};base64,${image.bytes.toString('base64')}`
}

it('migrates selected and historical images once without truncating oversized galleries or changing identities', async () => {
  const storage = fixture()
  const old = new DatabaseSync(storage.databasePath)
  databases.push(old)
  old.exec('PRAGMA foreign_keys = OFF')
  for (const migration of BUDDY_SCHEMA_MIGRATIONS.filter(item => item.version <= 47))
    old.exec(migration.sql)
  old.exec('PRAGMA user_version = 47; UPDATE storage_profile SET authority = \'sqlite\', migration_state = \'ready\'')
  const gallery = Array.from({ length: BUDDY_AVATAR_GALLERY_LIMIT + 1 }, (_, index) => avatar(index))
  old.prepare('UPDATE buddies SET avatar = ?, custom_avatars_json = ?, revision = 9 WHERE id = \'default\'').run(gallery[0]!, JSON.stringify(gallery))
  old.prepare('UPDATE buddies SET avatar = ?, deleted_at = updated_at WHERE id = \'npc-explorer\'').run(gallery[0]!)
  old.close()
  const migrated = storage.open()
  const repo = createBuddyRepository(migrated)
  const profile = repo.get('default')
  expect(profile.revision).toBe(9)
  expect(profile.executionRevision).toBe(9)
  expect(profile.customAvatars.map(id => avatarUrl(repo.readAvatar(id)))).toEqual(gallery)
  expect(JSON.stringify(profile)).not.toContain('base64')
  expect(migrated.prepare('SELECT count(*) AS n FROM buddy_avatar_images').get()?.n).toBe(gallery.length)
  expect(repo.get('npc-explorer')).toMatchObject({ avatar: profile.avatar, customAvatars: [profile.avatar] })
  expect(new ProductBuddyAvatars(migrated).read('default')).toMatchObject({
    avatar: { kind: 'image', sha256: profile.avatar!.slice(6), sizeBytes: 3, mimeType: 'image/png' },
    bytes: Buffer.from([1, 2, 0]),
  })
  await expect(new BuddiesService(repo).update({ buddyId: 'default', expectedRevision: 9, avatar: avatar(99) })).rejects.toMatchObject({ code: 'BUDDY_GALLERY_FULL' })
  const renamed = repo.update({ buddyId: 'default', expectedRevision: 9, name: 'Renamed' })
  expect(renamed.customAvatars).toEqual(profile.customAvatars)
  repo.update({ buddyId: 'default', expectedRevision: renamed.revision, avatar: null, customAvatars: [] })
  migrated.close()
  const reopened = storage.open()
  expect(reopened.prepare('SELECT count(*) AS n FROM buddy_avatar_images').get()?.n).toBe(1)
  expect(avatarUrl(createBuddyRepository(reopened).readAvatar(profile.avatar!))).toBe(avatar(0))
})

it('keeps in-flight execution versions on avatar edits and invalidates them on changes to identity or instructions', () => {
  const db = fixture().open()
  const repo = createBuddyRepository(db)
  const actor = repo.get('default')
  const original = { buddyId: actor.id, expectedRevision: actor.revision }
  const updated = repo.update({ ...original, avatar: avatar(8) })
  expect(updated.revision).toBeGreaterThan(actor.revision)
  expect(updated.executionRevision).toBe(actor.executionRevision)
  expect(() => repo.update({ ...original, name: 'Stale' })).toThrow(expect.objectContaining({ code: 'BUDDY_CONFLICT' }))
  const renamed = repo.update({ buddyId: actor.id, expectedRevision: updated.revision, name: 'New name' })
  expect(renamed.executionRevision).toBe(renamed.revision)
  const configured = repo.update({ buddyId: actor.id, expectedRevision: renamed.revision, settings: buddySettingsSchema.parse({ ...renamed.settings, instructions: 'Verify sources.' }) })
  expect(configured.executionRevision).toBe(configured.revision)
  expect(configured.executionRevision).not.toBe(renamed.executionRevision)
  const avatars = new ProductBuddyAvatars(db)
  expect(avatars.metadata([actor.id, 'unavailable', actor.id])).toEqual({ items: [
    { buddyId: actor.id, avatar: avatars.read(actor.id).avatar },
    { buddyId: 'unavailable', avatar: { kind: 'default' } },
  ] })
})

it('keeps shared images for duplicates and rejects unowned references without writing a partial profile', () => {
  const db = fixture().open()
  const repo = createBuddyRepository(db)
  const initial = repo.create({ name: 'Shared', kind: 'npc', avatar: avatar(1) })
  const copy = repo.duplicate({ buddyId: initial.id, expectedRevision: initial.revision })
  const before = repo.state()
  expect(() => repo.create({ name: 'Unrelated', customAvatars: [avatar(2), initial.avatar!] })).toThrow(expect.objectContaining({ code: 'VALIDATION_FAILED' }))
  expect(repo.state()).toEqual(before)
  repo.update({ buddyId: initial.id, expectedRevision: initial.revision, avatar: null, customAvatars: [] })
  expect(avatarUrl(repo.readAvatar(copy.avatar!))).toBe(avatar(1))
  repo.update({ buddyId: copy.id, expectedRevision: copy.revision, avatar: null, customAvatars: [] })
  expect(db.prepare('SELECT count(*) AS n FROM buddy_avatar_images').get()?.n).toBe(0)
})

it('retains only dependent images in task backups and restores the full gallery with companions', async () => {
  const storage = fixture()
  const source = storage.open()
  const repo = createBuddyRepository(source)
  const actor = repo.update({ buddyId: 'default', expectedRevision: repo.get('default').revision, avatar: avatar(1), customAvatars: [avatar(2)] })
  const other = repo.create({ name: 'Unrelated', avatar: avatar(3) })
  createConversationRepository(source).create({ id: 'task', branchId: 'branch', title: 'Task', spaceId: null, approvalPolicy: 'policy', executionProfile: 'workspace_write', createdAt: '2026-12-01T00:00:00.000Z' })
  const restored = fixture()
  restored.open().close()
  await rewriteIsolatedSnapshotDatabase(restored.databasePath, target => mergeBackupDatabase(target, source, ['buddies']))
  const result = createBuddyRepository(restored.open())
  expect(result.get(actor.id).customAvatars.map(result.readAvatar).map(avatarUrl)).toEqual([avatar(2), avatar(1)])
  expect(avatarUrl(result.readAvatar(other.avatar!))).toBe(avatar(3))
  source.close()
  await rewriteIsolatedSnapshotDatabase(storage.databasePath, db => selectBackupDatabase(db, ['tasks']))
  const tasks = createBuddyRepository(storage.open())
  expect(tasks.get(actor.id).customAvatars.map(tasks.readAvatar).map(avatarUrl)).toEqual([avatar(2), avatar(1)])
  expect(tasks.readAvatar(other.avatar!)).toBeNull()
})
