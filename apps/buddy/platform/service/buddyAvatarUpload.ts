import type { BuddyAvatarUpload, BuddyCreate, BuddyUpdate } from '../../shared/buddies/buddyApi'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { BUDDY_AVATAR_MAX_BYTES, buddyAvatarImageSchema } from '../../shared/buddies/buddyApi'

export interface BuddyAvatarImage {
  bytes: Uint8Array
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp'
}

export function avatarImageId(bytes: Uint8Array) {
  return `image:${createHash('sha256').update(bytes).digest('hex')}`
}

export function decodeBuddyAvatar(source: string): BuddyAvatarImage {
  const [header, data] = buddyAvatarImageSchema.parse(source).split(',')
  const bytes = Buffer.from(data!, 'base64')
  if (!bytes.length || bytes.length > BUDDY_AVATAR_MAX_BYTES || bytes.toString('base64') !== data)
    throw new Error('VALIDATION_FAILED')
  return { bytes, mimeType: header!.slice(5, -7) as BuddyAvatarImage['mimeType'] }
}

export function packBuddyAvatars<T extends BuddyCreate | BuddyUpdate>(input: T): T & BuddyAvatarUpload {
  const images = new Map<string, BuddyAvatarImage>()
  const refs = new Map<string, string>()
  function reference(source: string) {
    if (!source.startsWith('data:'))
      return source
    const cached = refs.get(source)
    if (cached)
      return cached
    const image = decodeBuddyAvatar(source)
    const id = avatarImageId(image.bytes)
    images.set(id, image)
    refs.set(source, id)
    return id
  }
  const avatar = input.avatar ? reference(input.avatar) : input.avatar
  const customAvatars = input.customAvatars?.map(reference)
  if (!images.size)
    return input
  const values = [...images.values()]
  const upload: BuddyAvatarUpload = {
    uploads: values.map(({ mimeType, bytes }) => ({ mimeType, size: bytes.length })),
    bytes: Buffer.concat(values.map(image => image.bytes)),
  }
  const result: T & BuddyAvatarUpload = { ...input }
  result.avatar = avatar
  result.customAvatars = customAvatars
  return Object.assign(result, upload)
}
