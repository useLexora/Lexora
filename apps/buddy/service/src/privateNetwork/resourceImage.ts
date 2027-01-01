import type { z } from 'zod'
import type { resourcePrepareImageSchema } from '../../../shared/privateNetwork/resources'
import type { productResourceSchema } from '../../../shared/productProtocol/views'
import { createHash } from 'node:crypto'
import { isAttachmentImageMimeType } from '../../../shared/conversation/attachmentFormats'
import { PrivateNetworkError } from '../../../shared/privateNetwork/pairing'
import { ProductProtocolError } from '../../../shared/productProtocol/errors'
import { detectReadingImageMime } from '../images/detectReadingImageMime'
import { ImageTransformError } from '../images/ImageTransformError'
import { MAX_IMAGE_BYTES, MAX_PREVIEW_BYTES, runNativeImage } from '../images/runNativeImage'
import { readSnapshotBytes } from './resourceSnapshot'

type ImageVariant = z.infer<typeof resourcePrepareImageSchema>['variant']
const maxOriginalBytes = { thumbnail: 32 * 1024, preview: 256 * 1024 } as const

export async function prepareResourceImage(resource: z.infer<typeof productResourceSchema>, path: string, variant: ImageVariant, check: () => void, signal: AbortSignal) {
  const { mimeType, name } = resource
  const size = Number(resource.sizeBytes)
  if (size > MAX_IMAGE_BYTES)
    throw new ProductProtocolError('FILE_TOO_LARGE')
  if (!isAttachmentImageMimeType(mimeType) && mimeType !== 'image/bmp')
    throw new ProductProtocolError('CONTENT_UNSUPPORTED')

  const { bytes, assertCurrent } = await readSnapshotBytes(path, size, check)
  check()
  const sourceDigest = resource.kind === 'attachment' ? createHash('sha256').update(bytes).digest('hex') : undefined
  if (sourceDigest && sourceDigest !== resource.revision)
    throw new PrivateNetworkError('VERSION_CHANGED')
  if (detectReadingImageMime(bytes) !== mimeType)
    throw new ProductProtocolError('CONTENT_UNSUPPORTED')
  const output = await runNativeImage(bytes, { operation: 'preview', options: { mimeType, variant } }, signal).catch((error: unknown) => {
    if (error instanceof ImageTransformError) {
      if (error.code === 'IMAGE_TRANSFORM_INPUT_TOO_LARGE' || error.code === 'IMAGE_TRANSFORM_OUTPUT_TOO_LARGE')
        throw new ProductProtocolError('FILE_TOO_LARGE')
      if (error.code === 'IMAGE_TRANSFORM_INVALID_IMAGE' || error.code === 'IMAGE_TRANSFORM_UNSUPPORTED_FORMAT')
        throw new ProductProtocolError('CONTENT_UNSUPPORTED')
    }
    throw new PrivateNetworkError('RESOURCE_UNAVAILABLE')
  })
  check()
  await assertCurrent()
  if (output.length > MAX_PREVIEW_BYTES[variant])
    throw new ProductProtocolError('FILE_TOO_LARGE')
  const type = detectReadingImageMime(output)
  if (type !== 'image/jpeg' && type !== 'image/png' && type !== 'image/webp')
    throw new PrivateNetworkError('RESOURCE_UNAVAILABLE')
  if (bytes.length <= maxOriginalBytes[variant] && output.length >= bytes.length)
    return { bytes, mimeType, name, variant: 'original' as const, assertCurrent, sourceDigest }
  const extension = type === 'image/jpeg' ? 'jpg' : type.slice('image/'.length)
  return { bytes: output, mimeType: type, name: `${variant}.${extension}`, variant, assertCurrent }
}
