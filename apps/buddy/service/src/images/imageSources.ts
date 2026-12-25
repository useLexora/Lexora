import type { Buffer } from 'node:buffer'
import type { ImageContent } from '../agent/contracts/ai'
import type { AttachmentService } from '../attachments/AttachmentService'
import type { DirectoryGrant } from '../directories/resolveGrantedPath'
import type { LinuxSessionWorkspace } from '../spaces/LinuxSessionWorkspace'
import type { ImageReferenceAccess } from './ImageReferenceAccess'
import { dirname } from 'node:path'
import { readBoundedFile } from '../../../platform/filesystem/boundedFile'
import { filePaths } from '../../../platform/filesystem/filePaths'
import { readStrictNativeBoundedFile } from '../../../platform/filesystem/nativeBoundedFile'
import { resolveFilePath } from '../../../platform/filesystem/resolveFilePath'
import { resolveGrantedPath } from '../directories/resolveGrantedPath'
import { detectReadingImageMime } from './detectReadingImageMime'

export type ImageSource
  = | { kind: 'file', path: string }
    | { kind: 'attachment' | 'artifact', id: string }
    | { kind: 'inspection', hash: string }

export function parseImageSource(value: string): ImageSource | null {
  if (!value.trim() || value.length > 8192 || value.includes('\0'))
    return null
  if (value.startsWith('image:'))
    return /^image:[\da-f]{64}$/.test(value) ? { kind: 'inspection', hash: value.slice(6) } : null
  for (const kind of ['attachment', 'artifact'] as const) {
    if (value.startsWith(`${kind}:`)) {
      const id = value.slice(kind.length + 1)
      return /^[\w.-]{1,256}$/.test(id) ? { kind, id } : null
    }
  }
  if (/^(?:artifact-image|data|https?|file):/i.test(value))
    return null
  return { kind: 'file', path: value }
}

type GenerationSource = Exclude<ImageSource, { kind: 'inspection' }> | { kind: 'legacy', id: string }

export function parseGenerationSources({ images, referenceIds }: { images?: unknown, referenceIds?: unknown }): GenerationSource[] | null {
  if (images !== undefined && referenceIds !== undefined)
    return null
  const values = images === undefined ? referenceIds : images
  if (values === undefined)
    return []
  if (!Array.isArray(values) || !values.length || values.length > 4 || new Set(values).size !== values.length)
    return null
  const sources: GenerationSource[] = []
  for (const value of values) {
    if (typeof value !== 'string' || !value.trim())
      return null
    if (images === undefined) {
      if (value.length > 256 || value.startsWith('image:'))
        return null
      sources.push({ kind: 'legacy', id: value })
      continue
    }
    const source = parseImageSource(value)
    if (!source || source.kind === 'inspection')
      return null
    sources.push(source)
  }
  return sources
}

export function imageFilePaths(images: readonly string[]) {
  return images.flatMap((value) => {
    const source = parseImageSource(value)
    return source?.kind === 'file' ? [source.path] : []
  })
}

export async function readImageFile(path: string, options: {
  cwd: string
  grants: readonly DirectoryGrant[]
  workspace?: Pick<LinuxSessionWorkspace, 'bytes'>
  approvedPath?: string
}, maxBytes: number, signal: AbortSignal) {
  const { workspace, approvedPath } = options
  signal.throwIfAborted()
  if (workspace)
    return workspace.bytes(approvedPath ?? path, maxBytes, signal)
  if (approvedPath) {
    const current = await resolveFilePath(path, 'existing', options.cwd)
    if (!current.isFile || current.canonicalPath !== approvedPath)
      throw new Error('DIRECTORY_GRANT_CHANGED')
    return readStrictNativeBoundedFile(dirname(approvedPath), approvedPath, maxBytes, signal)
  }
  const target = await resolveGrantedPath(options.grants, filePaths.resolveInput(path, options.cwd), 'existing')
  return readBoundedFile(target.root, target.canonicalPath, maxBytes, signal)
}

export function imageContent(bytes: Buffer, maxBytes: number): ImageContent {
  const mimeType = detectReadingImageMime(bytes)
  if (!mimeType || bytes.byteLength > maxBytes)
    throw new Error('IMAGE_READING_UNSUPPORTED')
  return { type: 'image', mimeType, data: bytes.toString('base64') }
}

export async function readDesktopImageSnapshot(
  references: ImageReferenceAccess,
  attachments: Pick<AttachmentService, 'readSnapshotBytes'>,
  grants: readonly DirectoryGrant[],
  reference: string,
  maxBytes: number,
  signal: AbortSignal,
) {
  const id = reference.slice(reference.indexOf(':') + 1)
  const [item] = references.resolve([id], signal)
  if (!item || item.imageRef !== reference || item.sizeBytes > maxBytes)
    throw new Error('IMAGE_REFERENCE_UNAVAILABLE')
  if (item.sourceKind === 'attachment')
    return attachments.readSnapshotBytes(id, references.options.conversationId, signal)
  const location = await resolveGrantedPath(grants, item.path, 'existing')
  if (location.canonicalPath !== item.path)
    throw new Error('IMAGE_REFERENCE_UNAVAILABLE')
  return readBoundedFile(location.root, location.canonicalPath, maxBytes, signal)
}
