import type { DatabaseSync } from 'node:sqlite'
import type { BuddyAvatarImage } from '../../../platform/service/buddyAvatarUpload'
import { Buffer } from 'node:buffer'
import { avatarImageId, decodeBuddyAvatar } from '../../../platform/service/buddyAvatarUpload'

export function storeBuddyAvatar(database: DatabaseSync, source: string | BuddyAvatarImage) {
  const { bytes, mimeType } = typeof source === 'string' ? decodeBuddyAvatar(source) : source
  const id = avatarImageId(bytes)
  database.prepare('INSERT INTO buddy_avatar_images (id, mime_type, bytes) VALUES (?, ?, ?) ON CONFLICT(id) DO NOTHING').run(id, mimeType, bytes)
  return id
}

export function readBuddyAvatarImage(database: DatabaseSync, id: string) {
  const row = database.prepare('SELECT mime_type, bytes FROM buddy_avatar_images WHERE id = ?').get(id)
  return row && { bytes: Buffer.from(row.bytes as Uint8Array), mimeType: row.mime_type as BuddyAvatarImage['mimeType'] }
}

export function pruneBuddyAvatars(database: DatabaseSync) {
  database.exec(`DELETE FROM buddy_avatar_images WHERE id NOT IN (
    SELECT value FROM buddies, json_each(buddies.custom_avatars_json) WHERE value IS NOT NULL
    UNION SELECT avatar FROM buddies WHERE avatar IS NOT NULL
  )`)
}
