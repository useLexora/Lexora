import { z } from 'zod'
import { isAttachmentImageMimeType, isDocumentMimeType } from '../../../shared/conversation/attachmentFormats'
import { isTextAttachmentMimeType } from '../../../shared/conversation/attachmentPolicy'
import { runNativeImage } from '../images/runNativeImage'
import { AttachmentError } from './AttachmentService'
import { hasDocumentSignature } from './validateDocumentBytes'

const imageInfoSchema = z.object({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  mimeType: z.enum(['image/png', 'image/jpeg', 'image/gif', 'image/webp']),
}).strict()

export async function validateResourceBytes(resource: { mimeType: string, sizeBytes: number }, bytes: Uint8Array): Promise<void> {
  if (bytes.byteLength !== resource.sizeBytes)
    throw new AttachmentError('ATTACHMENT_INVALID')
  try {
    if (isDocumentMimeType(resource.mimeType)) {
      if (!hasDocumentSignature(resource.mimeType, bytes))
        throw new AttachmentError('ATTACHMENT_INVALID')
      return
    }
    if (isTextAttachmentMimeType(resource.mimeType)) {
      new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      return
    }
    if (!isAttachmentImageMimeType(resource.mimeType))
      return
    const result = await runNativeImage(bytes, { operation: 'validate', options: { mimeType: resource.mimeType } })
    const info = imageInfoSchema.parse(JSON.parse(result.toString('utf8')))
    if (info.mimeType !== resource.mimeType)
      throw new AttachmentError('ATTACHMENT_INVALID')
  }
  catch (error) {
    throw new AttachmentError('ATTACHMENT_INVALID', { cause: error })
  }
}
