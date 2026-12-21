import type { DatabaseSync } from 'node:sqlite'
import type { z } from 'zod'
import type { productAvatarSchema } from '../../../shared/productProtocol/avatars'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { BUDDY_AVATAR_MAX_BYTES, buddyAvatarSchema } from '../../../shared/buddies/buddyApi'
import { readBuddyAvatarImage } from '../storage/buddyAvatarImages'

export class ProductBuddyAvatars {
  readonly #database: DatabaseSync
  constructor(database: DatabaseSync) {
    this.#database = database
  }

  metadata(buddyIds: string[]) {
    const ids = [...new Set(buddyIds)]
    if (!this.#database.prepare('SELECT 1 FROM sqlite_schema WHERE name = \'buddy_avatar_images\'').get())
      return { items: ids.map(buddyId => ({ buddyId, avatar: this.read(buddyId).avatar })) }
    const rows = this.#database.prepare(`SELECT wanted.value AS id, b.avatar, i.mime_type AS mimeType, length(i.bytes) AS sizeBytes
      FROM json_each(?) wanted LEFT JOIN buddies b ON b.id = wanted.value
      LEFT JOIN buddy_avatar_images i ON i.id = b.avatar ORDER BY wanted.key`).all(JSON.stringify(ids))
    const items = rows.map(row => ({
      buddyId: String(row.id),
      avatar: this.#describe(row.avatar, row.mimeType, Number(row.sizeBytes)),
    }))
    return { items }
  }

  #describe(value: unknown, mimeType: unknown, sizeBytes: number): z.infer<typeof productAvatarSchema> {
    const source = buddyAvatarSchema.safeParse(value).data
    if (source?.startsWith('preset:'))
      return { kind: 'preset', preset: source.slice(7) as Extract<z.infer<typeof productAvatarSchema>, { kind: 'preset' }>['preset'] }
    if (source?.startsWith('image:') && (mimeType === 'image/png' || mimeType === 'image/jpeg' || mimeType === 'image/webp'))
      return { kind: 'image', sha256: source.slice(6), mimeType, sizeBytes }
    return { kind: 'default' }
  }

  read(buddyId: string): { avatar: z.infer<typeof productAvatarSchema>, bytes?: Buffer } {
    const row = this.#database.prepare('SELECT avatar FROM buddies WHERE id = ?').get(buddyId)
    const parsed = buddyAvatarSchema.safeParse(row?.avatar ?? null)
    const source = parsed.success ? parsed.data : null
    if (!source || source.startsWith('preset:'))
      return { avatar: this.#describe(source, null, 0) }
    if (source.startsWith('image:')) {
      const image = readBuddyAvatarImage(this.#database, source)
      if (!image)
        return { avatar: { kind: 'default' } }
      return { avatar: this.#describe(source, image.mimeType, image.bytes.length), bytes: image.bytes }
    }
    const [header, data] = source.split(',')
    const bytes = Buffer.from(data!, 'base64')
    if (!bytes.length || bytes.length > BUDDY_AVATAR_MAX_BYTES || bytes.toString('base64') !== data)
      return { avatar: { kind: 'default' } }
    return { avatar: { kind: 'image', sha256: createHash('sha256').update(bytes).digest('hex'), mimeType: header!.slice(5, -7) as 'image/png' | 'image/jpeg' | 'image/webp', sizeBytes: bytes.length }, bytes }
  }
}
