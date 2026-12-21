import type { DatabaseSync } from 'node:sqlite'
import { storeBuddyAvatar } from '../buddyAvatarImages'

export const BUDDY_V48_AVATAR_IMAGES_SQL = `
CREATE TABLE buddy_avatar_images (
  id TEXT PRIMARY KEY NOT NULL,
  mime_type TEXT NOT NULL CHECK (mime_type IN ('image/png', 'image/jpeg', 'image/webp')),
  bytes BLOB NOT NULL CHECK (length(bytes) BETWEEN 1 AND 2097152)
);
`

export function migrateBuddyAvatars(database: DatabaseSync) {
  const read = database.prepare('SELECT avatar, custom_avatars_json FROM buddies WHERE id = ?')
  const update = database.prepare('UPDATE buddies SET avatar = ?, custom_avatars_json = ? WHERE id = ?')
  for (const { id } of database.prepare('SELECT id FROM buddies WHERE avatar LIKE \'data:%\' OR custom_avatars_json <> \'[]\'').all()) {
    const row = read.get(id!)!
    const avatar = row.avatar as string | null
    const gallery = new Set<string>(JSON.parse(String(row.custom_avatars_json)))
    if (avatar?.startsWith('data:'))
      gallery.add(avatar)
    const refs = new Map<string, string>()
    for (const source of gallery) {
      if (!source.startsWith('preset:'))
        refs.set(source, storeBuddyAvatar(database, source))
    }
    update.run(avatar && (refs.get(avatar) ?? avatar), JSON.stringify([...new Set(refs.values())]), id!)
  }
}
