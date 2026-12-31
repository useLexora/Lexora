import type { BuddyLocalResource } from '../../../shared/conversation/localResource'
import { realpath, stat } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import { filePaths } from '../../../platform/filesystem/filePaths'
import { buddyLocalResourceSchema, localResourcePathSchema } from '../../../shared/conversation/localResource'
import { createSensitivePathMatcher } from '../permissions/sensitivePaths'
import { BuddyServiceError } from '../rpc/runtimeRequest'
import { AttachmentError, inferMimeType } from './AttachmentService'

const sensitivePaths = createSensitivePathMatcher()

export async function inspectLocalResource(path: string): Promise<BuddyLocalResource> {
  localResourcePathSchema.parse(path)
  if (sensitivePaths.matches(path))
    throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
  let canonicalPath: string
  let info
  try {
    canonicalPath = await realpath(filePaths.resolveInput(path))
    if (sensitivePaths.matches(canonicalPath))
      throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
    info = await stat(canonicalPath)
  }
  catch (cause) {
    if (cause instanceof BuddyServiceError)
      throw cause
    if (['EACCES', 'EPERM'].includes((cause as NodeJS.ErrnoException).code ?? ''))
      throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
    throw new AttachmentError('ATTACHMENT_NOT_FOUND', { cause })
  }
  if (!info.isFile() && !info.isDirectory())
    throw new AttachmentError('VALIDATION_FAILED')
  return describeLocalResource(canonicalPath, info.isDirectory() ? 'directory' : 'file', info.size)
}

export function describeLocalResource(canonicalPath: string, kind: 'directory' | 'file', sizeBytes: number): BuddyLocalResource {
  return buddyLocalResourceSchema.parse({
    kind,
    mimeType: kind === 'directory' ? 'inode/directory' : extname(canonicalPath).toLowerCase() === '.avif' ? 'image/avif' : inferMimeType(canonicalPath),
    name: basename(canonicalPath) || canonicalPath,
    path: canonicalPath,
    sizeBytes: kind === 'directory' ? 0 : sizeBytes,
  })
}
