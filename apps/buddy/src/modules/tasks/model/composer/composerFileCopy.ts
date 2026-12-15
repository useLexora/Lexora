import type { BuddyComposerResource, BuddyComposerSourceOrigin } from '@buddy-shared/conversation/composerResource'
import { BUDDY_MEDIA_EXTENSIONS, BUDDY_MEDIA_FILE_BYTES_LIMIT, normalizeAttachmentMimeType } from '@buddy-shared/conversation/attachmentFormats'
import { BUDDY_ATTACHMENT_TOTAL_BYTES_LIMIT, BUDDY_TEXT_ATTACHMENT_BYTES_LIMIT, BUDDY_TEXT_ATTACHMENT_EXTENSIONS, getAttachmentKind } from '@buddy-shared/conversation/attachmentPolicy'

const textExtensions = new Set<string>(BUDDY_TEXT_ATTACHMENT_EXTENSIONS)

export function composerFileKind(file: File) {
  const dot = file.name.lastIndexOf('.')
  const extension = dot > 0 ? file.name.slice(dot + 1).toLowerCase() : ''
  if (textExtensions.has(extension))
    return 'text'
  if (extension === 'pdf')
    return 'pdf'
  const mediaType = BUDDY_MEDIA_EXTENSIONS[`.${extension}` as keyof typeof BUDDY_MEDIA_EXTENSIONS]
  return getAttachmentKind(mediaType ?? normalizeAttachmentMimeType(file.type))
}

export function exceedsFileCopyLimit(file: File): boolean {
  const kind = composerFileKind(file)
  if (kind === 'text')
    return file.size > BUDDY_TEXT_ATTACHMENT_BYTES_LIMIT
  if (kind === 'audio' || kind === 'video')
    return file.size > BUDDY_MEDIA_FILE_BYTES_LIMIT
  return file.size > BUDDY_ATTACHMENT_TOTAL_BYTES_LIMIT
}

export type ComposerInputResource = Pick<BuddyComposerResource, 'kind' | 'mimeType' | 'resourceId' | 'localReference' | 'sourcePath'> & {
  attachmentId?: string
  source?: BuddyComposerSourceOrigin
}

export function workspaceReferenceOf(resource: ComposerInputResource) {
  return resource.source && 'workspaceReference' in resource.source ? resource.source.workspaceReference : undefined
}

export function requiresLocalFileAccess(resource: ComposerInputResource): boolean {
  if (workspaceReferenceOf(resource))
    return false
  if (resource.kind === 'directory')
    return true
  if (resource.attachmentId || (resource.source && 'attachmentId' in resource.source))
    return false
  if (resource.source && 'localReference' in resource.source) {
    const { origin, localReference } = resource.source
    return !(localReference.kind === 'file' && origin && 'artifactId' in origin)
  }
  return Boolean(resource.localReference || resource.sourcePath)
}
