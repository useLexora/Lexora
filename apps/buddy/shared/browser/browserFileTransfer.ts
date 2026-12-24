import { z } from 'zod'
import { BUDDY_ATTACHMENT_TOTAL_BYTES_LIMIT } from '../conversation/attachmentPolicy'
import { BROWSER_UPLOAD_MAX_FILES, browserPathSchema } from './primitives'

export const BROWSER_UPLOAD_MAX_BYTES = BUDDY_ATTACHMENT_TOTAL_BYTES_LIMIT

export const browserFileTransferSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('upload'),
    files: z.array(z.object({
      name: z.string().min(1).max(255).regex(/^[^/\\\p{Cc}\p{Cf}]+$/u),
      size: z.number().int().min(0).max(BROWSER_UPLOAD_MAX_BYTES),
    }).strict()).min(1).max(BROWSER_UPLOAD_MAX_FILES),
  }).strict(),
  z.object({
    kind: z.literal('download'),
    directory: browserPathSchema,
    device: z.string().regex(/^\d{1,24}$/),
    inode: z.string().regex(/^\d{1,40}$/),
  }).strict(),
])

export const browserFileTransferShape = {
  transfer: browserFileTransferSchema.optional(),
  bytes: z.instanceof(Uint8Array).refine(value => value.byteLength <= BROWSER_UPLOAD_MAX_BYTES).optional(),
}

export type BrowserFileTransfer = z.infer<typeof browserFileTransferSchema>

export interface BrowserUploadFile {
  name: string
  base64: string
  mimeType: string
}
