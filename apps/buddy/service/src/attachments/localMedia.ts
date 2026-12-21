import type { ImageContent } from '@earendil-works/pi-ai'
import type { BuddyDocumentMimeType } from '../../../shared/conversation/attachmentFormats'
import type { DirectoryGrant } from '../directories/resolveGrantedPath'
import type { AttachmentFileInput } from './AttachmentDocumentReference'
import { basename, extname } from 'node:path'
import { BoundedFileReadError, readBoundedFile } from '../../../platform/filesystem/boundedFile'
import { filePaths } from '../../../platform/filesystem/filePaths'
import { BUDDY_MEDIA_EXTENSIONS, BUDDY_MEDIA_FILE_BYTES_LIMIT } from '../../../shared/conversation/attachmentFormats'
import { GrantedPathError, resolveGrantedPath } from '../directories/resolveGrantedPath'
import { detectReadingImageMime } from '../images/detectReadingImageMime'
import { ImageTransformError } from '../images/ImageTransformError'
import { runNativeImage } from '../images/runNativeImage'
import { hasDocumentSignature } from './validateDocumentBytes'

export interface LocalMediaAccess {
  cwd: string
  getGrants: (toolCallId: string) => readonly DirectoryGrant[]
}

export interface LocalMediaPaths {
  imagePaths?: string[]
  filePaths?: string[]
}

const documents = new Map<string, BuddyDocumentMimeType>([['.pdf', 'application/pdf'], ...Object.entries(BUDDY_MEDIA_EXTENSIONS)])
const totalBytes = 32 * 1024 * 1024

export async function resolveLocalMedia(access: LocalMediaAccess | undefined, toolCallId: string, input: LocalMediaPaths, signal?: AbortSignal) {
  const images: ImageContent[] = []
  const files: AttachmentFileInput[] = []
  let remaining = totalBytes
  async function load(path: string, label: string, document?: BuddyDocumentMimeType) {
    signal?.throwIfAborted()
    if (!access)
      throw new Error('LOCAL_MEDIA_UNAVAILABLE')
    if (!path.trim() || path.includes('\0'))
      throw new Error(`${label}: INVALID_PATH`)
    try {
      const location = await resolveGrantedPath(access.getGrants(toolCallId), filePaths.resolveInput(path, access.cwd), 'existing')
      const bytes = await readBoundedFile(location.root, location.canonicalPath, Math.min(remaining, BUDDY_MEDIA_FILE_BYTES_LIMIT), signal)
      remaining -= bytes.length
      if (document) {
        if (!hasDocumentSignature(document, bytes))
          throw new Error('INVALID_DOCUMENT')
        files.push({ name: basename(path), mimeType: document, data: bytes.toString('base64') })
      }
      else {
        const mimeType = detectReadingImageMime(bytes)
        if (!mimeType || mimeType === 'image/bmp')
          throw new Error('UNSUPPORTED_IMAGE')
        await runNativeImage(bytes, { operation: 'validate', options: { mimeType } }, signal)
        images.push({ type: 'image', mimeType, data: bytes.toString('base64') })
      }
    }
    catch (error) {
      signal?.throwIfAborted()
      const code = error instanceof GrantedPathError || error instanceof BoundedFileReadError || error instanceof ImageTransformError ? error.code : document ? 'INVALID_DOCUMENT' : 'INVALID_IMAGE'
      throw new Error(`${label}: ${code}`, { cause: error })
    }
  }
  for (const [index, path] of (input.imagePaths ?? []).entries())
    await load(path, `imagePaths[${index}]`)
  for (const [index, path] of (input.filePaths ?? []).entries()) {
    const mimeType = documents.get(extname(path).toLowerCase())
    if (!mimeType)
      throw new Error(`filePaths[${index}]: UNSUPPORTED_FILE_TYPE`)
    await load(path, `filePaths[${index}]`, mimeType)
  }
  signal?.throwIfAborted()
  return { images, files }
}
